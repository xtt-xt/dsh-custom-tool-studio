/** DSH 0.3 compatibility adapter: label successful live registrations, not names. */
import { readFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const original = Symbol.for('cordis.original')
const services = new WeakMap()
const observeOnly = (fn) => { try { return fn() } catch { return undefined } }

function within(root, candidate) {
  const rel = relative(root, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function packageFromFile(file) {
  let dir = dirname(file)
  for (;;) {
    try {
      const { name } = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      return typeof name === 'string' && name ? { name, dir } : undefined
    } catch (error) {
      if (error?.code !== 'ENOENT') return undefined
    }
    const parent = dirname(dir)
    if (dir === parent) return undefined
    dir = parent
  }
}

/** Resolve the owning Loader package, not the package implementing execute(). */
export function makeProviderResolver(ctx, installDir) {
  const cache = new WeakMap()
  const shipped = installDir && dirname(dirname(installDir))
  const bundledModules = installDir && join(installDir, 'node_modules')
  const installUrl = installDir && pathToFileURL(join(installDir, 'package.json')).href
  return (caller, kind) => {
    const visited = new Set()
    let fiber = caller?.fiber
    while (fiber && !visited.has(fiber)) {
      visited.add(fiber)
      const entry = fiber.entry
      const spec = entry?.options?.name
      if (typeof spec === 'string' && !spec.startsWith('cordis:') && !entry.options.group) {
        if (!cache.has(entry)) {
          const tree = entry.parent?.tree
          const base = tree?.ctx?.baseUrl ?? installUrl
          let pkg
          const packages = ctx.get?.('pluginPackages')
          if (isAbsolute(spec)) pkg = packageFromFile(spec)
          else if (spec.startsWith('file:') || spec.startsWith('.')) {
            pkg = packageFromFile(fileURLToPath(new URL(spec, base)))
          } else {
            for (const anchor of new Set([tree?.bareBaseUrl, base, installUrl])) {
              if (!anchor) continue
              pkg = observeOnly(() => packages?.packageOf?.(spec, anchor))
              if (pkg) break
            }
          }
          const id = typeof pkg?.name === 'string' && pkg.name ? pkg.name : undefined
          const resolution = packages?.resolution?.entries
          const bundled = !!(id && typeof pkg.dir === 'string' && (
            (Array.isArray(resolution) && resolution.some((entry) => entry.scope === 'installation' && entry.name === id && typeof entry.packageDir === 'string' && relative(entry.packageDir, pkg.dir) === ''))
            || (isAbsolute(pkg.dir) && ((bundledModules && within(bundledModules, pkg.dir))
              || (shipped && basename(shipped) === 'node_modules' && within(shipped, pkg.dir))))))
          cache.set(entry, id ? { id, bundled } : undefined)
        }
        const pkg = cache.get(entry)
        if (pkg) return { id: pkg.id, builtin: pkg.bundled && kind === 'register' }
        // Do not fall through to the enclosing package after seeing a real,
        // different entry whose package could not be confirmed.
        return undefined
      }
      fiber = fiber.parent?.fiber
    }
  }
}

function note(map, layer, value, source) {
  if (!layer || !value || typeof value !== 'object') return
  let table = map.get(layer)
  if (!table) map.set(layer, table = new WeakMap())
  const prev = table.get(value)
  // Two different includers can add the same registry to one layer. Without
  // the anonymous insertion keys there is no safe single owner in that case.
  table.set(value, prev === undefined || (prev?.id === source?.id && prev?.builtin === source?.builtin)
    ? source ?? null : null)
}

/** Observe only this ToolsService instance; restore both descriptors on unload. */
export function observeToolService(raw, providerOf) {
  if (!raw?.layers?.global || !(raw.layers.scoped instanceof Map) || typeof raw.ownLayer !== 'function' || services.has(raw)) return
  const prototype = Object.getPrototypeOf(raw)
  const data = { register: new WeakMap(), include: new WeakMap() }
  const restore = []
  const stop = () => {
    services.delete(raw)
    for (const [key, wrapper] of restore) {
      if (Object.getOwnPropertyDescriptor(raw, key)?.value === wrapper) Reflect.deleteProperty(raw, key)
    }
  }
  try {
    for (const key of ['register', 'include']) {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, key)
      if (typeof descriptor?.value !== 'function' || Object.hasOwn(raw, key)) { stop(); return }
      const fn = descriptor.value
      const wrapper = function (value) {
        const dispose = Reflect.apply(fn, this, arguments)
        observeOnly(() => {
          const layer = this.ownLayer()
          const provider = providerOf(this.ctx, key)
          if (key === 'register') {
            // A named registration can only have one live owner in this layer.
            if (layer?.tools?.get(value.name) !== value) return
            let table = data.register.get(layer)
            if (!table) data.register.set(layer, table = new WeakMap())
            table.set(value, provider ?? null)
          } else note(data.include, layer, value, provider)
        })
        return dispose
      }
      Object.defineProperty(raw, key, { ...descriptor, value: wrapper })
      restore.push([key, wrapper])
    }
  } catch { stop(); return }
  services.set(raw, data)
  return stop
}

export function toolProvenance(service) {
  const data = observeOnly(() => services.get(service?.[original] ?? service))
  return (kind, layer, value) => data?.[kind]?.get(layer)?.get(value) ?? undefined
}

export const name = 'custom-tool-studio-provenance'

/** Subscribe before releasing the host tools row; never inject the tools service. */
export function apply(ctx) {
  const installed = new Map()
  const providerOf = makeProviderResolver(ctx, process.env.DSH_INSTALL_DIR)
  const watch = (raw) => observeOnly(() => {
    raw = raw?.[original] ?? raw
    if (!raw || installed.has(raw)) return
    const stop = observeToolService(raw, providerOf)
    if (stop) installed.set(raw, stop)
  })
  ctx.on('internal/status', (fiber) => observeOnly(() => {
    for (const provision of fiber.provisions ?? []) {
      if (provision.name === 'tools') watch(provision.value)
    }
  }), { global: true })
  ctx.on('internal/service', (key, value) => { if (key === 'tools') watch(value) }, { global: true })
  observeOnly(() => watch(ctx.get?.('tools')))
  ctx.provide('customToolStudioProvenanceReady', true)
  return () => { for (const stop of installed.values()) stop() }
}
