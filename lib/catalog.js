/** Read-only inventory. Neither a ToolDefinition nor an origin is sent to the Web UI. */

import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { visibilityId } from './visibility.js'

const compare = (a, b) => a.name.localeCompare(b.name)
const attempt = (read) => {
  try { return read() } catch { return undefined }
}

/** DSH 0.3's public manager list has counts, but not definition identities.
 * Use the live instance's identity handle only on the known manager shape. */
export async function readManagedMcpOwners(manager) {
  const servers = attempt(() => manager?.list())
  const instances = attempt(() => manager?.[Symbol.for('cordis.original')]?.instances ?? manager?.instances)
  if (!Array.isArray(servers) || !(instances instanceof Map)) return undefined
  const owners = await Promise.all(servers.map(async ({ name, status } = {}) => {
    if (typeof name !== 'string' || !name || status?.state !== 'connected') return
    const record = instances.get(name)
    if (!record || record.retired || typeof record.instance?.ready?.then !== 'function') return
    // The manager publishes 'connected' only after this promise has settled.
    try {
      const handle = await record.instance.ready
      if (typeof handle?.registers !== 'function') return
      return { name, registers(definition) {
        return instances.get(name) === record && !record.retired && handle.registers(definition)
      } }
    } catch { return undefined }
  }))
  return owners.filter(Boolean)
}

function underlying(tool) {
  const seen = new Set([tool])
  while (tool?.origin && typeof tool.origin === 'object' && !seen.has(tool.origin)) {
    tool = tool.origin
    seen.add(tool)
  }
  return tool
}

function row(tool) {
  if (typeof tool?.name !== 'string' || !tool.name) return undefined
  return { name: tool.name, description: typeof tool.description === 'string' ? tool.description : '' }
}

/**
 * DSH 0.3 has no public process-wide directory. Read the known registration
 * layers when present, plus unscoped resolved registrations and model entries.
 * An absent/changed private layout must not break custom tool management.
 * Do not call tools, load plugins, traverse all Agent roots, or infer sources
 * from names. Providers must be verified by definition identity.
 */
export function readToolCatalog({ raw, registry, custom, studio, PtcRegistry, provenance, mcpOwners, onControllable }) {
  const plugins = new Map()
  const mcp = new Map()
  const builtin = []
  const unknown = []
  const seen = new Map()
  const own = new Set([...custom, ...studio].map(underlying))
  const ownRows = []
  const builtinDefinitions = new Set()
  const nameOwners = new Map()
  const markName = (name, tool) => {
    if (!nameOwners.has(name)) nameOwners.set(name, new Set())
    nameOwners.get(name).add(tool)
  }

  const add = (tool, provider, fromLayer = false, scope) => {
    const item = row(tool)
    if (!item) return
    const source = underlying(tool)
    // A host wrapper normally retains the name. Preserve a different-name
    // alias instead of hiding it as a duplicate of the original declaration.
    if (source === tool || source.name === tool.name) tool = source
    markName(item.name, tool)
    if ((source === tool && own.has(source)) || custom.has(tool) || studio.has(tool)) return
    if (!seen.has(tool)) seen.set(tool, { item, sources: new Map(), unobserved: false })
    const record = seen.get(tool)
    if (provider) record.sources.set(`${provider.builtin}:${provider.id}`, provider)
    else if (fromLayer) record.unobserved = true
    if (fromLayer && scope === undefined && tool === source) record.global = true
    if (fromLayer && scope !== undefined) record.scoped = true
  }
  const addSource = (read, provider, fromLayer = false, scope) => attempt(() => {
    for (const tool of read() ?? []) add(tool, provider, fromLayer, scope)
  })

  // We can attest only to successful registrations we own, not names from disk.
  for (const tool of studio) {
    const item = row(tool)
    if (item) { ownRows.push(item); markName(item.name, underlying(tool)) }
  }
  for (const tool of custom) if (row(tool)) markName(tool.name, underlying(tool))
  if (ownRows.length) plugins.set('dsh-custom-tool-studio', ownRows)

  const layers = attempt(() => {
    const table = raw?.layers
    if (!table?.global || !(table.scoped instanceof Map)) return []
    return [[undefined, table.global], ...table.scoped]
  }) ?? []
  // Built-in PTC transport is reserved by the host. Prove its identity using
  // the official runtime class and the root-owned object, not the name alone.
  for (const scope of new Set([undefined, ...layers.map(([scope]) => scope)])) {
    const root = attempt(() => raw?.selectBaseRoot?.(scope))
    if (typeof PtcRegistry !== 'function' || !(root instanceof PtcRegistry)) continue
    const entry = attempt(() => root.get('run_code'))
    if (entry && !builtinDefinitions.has(entry)) {
      builtinDefinitions.add(entry)
      add(entry)
    }
    addSource(() => root.bindings(scope))
  }
  for (const [scope, layer] of layers) {
    attempt(() => {
      for (const [, tool] of layer.tools.entries()) add(tool, provenance?.('register', layer, tool), true, scope)
    })
    for (const included of attempt(() => [...layer.includes.values()]) ?? []) {
      addSource(() => included.getAll(scope), provenance?.('include', layer, included), true, scope)
    }
  }
  addSource(() => raw?.registrations?.getAll?.())
  addSource(() => registry?.getAll?.())

  for (const [tool, { item, sources, unobserved, global, scoped }] of seen) {
    const provider = !unobserved && sources.size === 1 ? sources.values().next().value : undefined
    const mcpNames = new Set((mcpOwners ?? []).filter((owner) => attempt(() => owner.registers(tool)) === true).map(({ name }) => name))
    const control = (page, owner) => {
      if (global && !scoped && !builtinDefinitions.has(tool) && !['run_code', 'custom_tool_manage', 'custom_tool_unlock'].includes(item.name)
        && nameOwners.get(item.name)?.size === 1) {
        onControllable?.({ page, owner, name: item.name, id: visibilityId(page, owner, item.name) }, item)
      }
    }
    if (mcpNames.size === 1) {
      const name = mcpNames.values().next().value
      control('mcp', name)
      if (!mcp.has(name)) mcp.set(name, [])
      mcp.get(name).push(item)
    } else if (mcpNames.size > 1) unknown.push(item)
    else if (builtinDefinitions.has(tool) || provider?.builtin) {
      if (provider) control('builtin', provider.id)
      builtin.push(item)
    }
    else if (provider) {
      control('plugins', provider.id)
      if (!plugins.has(provider.id)) plugins.set(provider.id, [])
      plugins.get(provider.id).push(item)
    } else unknown.push(item)
  }

  return {
    partial: true,
    mcpAvailable: mcpOwners !== undefined,
    mcp: [...mcp].sort(([a], [b]) => a.localeCompare(b))
      .map(([id, tools]) => ({ id, title: id, tools: tools.sort(compare) })),
    plugins: [...plugins].sort(([a], [b]) => a.localeCompare(b))
      .map(([id, tools]) => ({ id, title: id, tools: tools.sort(compare) })),
    builtin: builtin.sort(compare),
    unknown: unknown.sort(compare),
  }
}

/** Resolve from the host installation, never from a separately bundled copy. */
export async function loadHostPtcRegistry(installDir) {
  if (!installDir) return undefined
  const entry = attempt(() => createRequire(resolve(installDir, 'package.json')).resolve('@deepseek-ai/dsh-tool-registry-ptc'))
  if (!entry) return undefined
  try { return (await import(pathToFileURL(entry).href)).PtcToolRegistry } catch { return undefined }
}
