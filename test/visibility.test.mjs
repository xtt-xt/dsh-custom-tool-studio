import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { apply } from '../index.js'
import { createStore } from '../lib/store.js'
import { observeToolService } from '../lib/provenance.js'

const dir = mkdtempSync(join(tmpdir(), 'cts-visibility-'))
process.env.DSH_CUSTOM_TOOLS_DIR = dir
const store = createStore(dir)
const routes = new Map()
const effects = []
const listeners = new Map()
const agents = []
const events = (name, payload) => { for (const fn of listeners.get(name) ?? []) fn(payload) }
const layer = () => ({ tools: new Map(), includes: new Set() })
const global = layer()
class Tools {
  layers = { global, scoped: new Map() }
  ownLayer() { return global }
  get(name) { return global.tools.get(name) }
  getAll() { return [...global.tools.values(), ...[...global.includes].flatMap((entry) => entry.getAll())] }
  register(definition) {
    assert.ok(!global.tools.has(definition.name))
    global.tools.set(definition.name, definition)
    events('tools/change')
    return () => { global.tools.delete(definition.name); events('tools/change') }
  }
  include(registry) {
    global.includes.add(registry)
    events('tools/change')
    return () => { global.includes.delete(registry); events('tools/change') }
  }
}
const tools = new Tools()
const stopObserver = observeToolService(tools, ({ id, builtin }) => ({ id, builtin }))
const setup = (id, builtin, name) => {
  tools.ctx = { id, builtin }
  return tools.register({ name, description: name })
}
const plugin = 'feature_tool'
const builtin = 'todo_write'
const remote = { name: 'server_tool', description: 'MCP fixture' }
const unknown = { name: 'unverified', description: '' }
global.tools.set(unknown.name, unknown)
const removePlugin = setup('some-plugin', false, plugin)
setup('core', true, builtin)
const onlyScope = layer()
onlyScope.tools.set(plugin, { name: plugin, description: 'a different local definition' })
const scope = {}
const instances = new Map()
let connected = false
let notifyMcp
const mcpManager = {
  instances,
  list: () => [{ name: 'fixture', status: { state: connected ? 'connected' : 'connecting' } }],
  async *watch(signal) {
    yield this.list()
    while (!signal.aborted) {
      await new Promise((resolve) => {
        notifyMcp = resolve
        signal.addEventListener('abort', resolve, { once: true })
      })
      if (!signal.aborted) yield this.list()
    }
  },
}
const ctx = {
  tools,
  systemPrompt: { context: () => () => {} },
  webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
  effect(fn) { effects.push(fn()) },
  inject(services, fn) { if (services.includes('mcpManager')) fn(ctx) },
  get(name) { return { tools, mcpManager, agents: { list: () => agents } }[name] },
  logger: { warn(message) { throw new Error(message) } },
  on(name, fn) {
    if (!listeners.has(name)) listeners.set(name, new Set())
    listeners.get(name).add(fn)
    return () => listeners.get(name).delete(fn)
  },
}
const agent = (id) => {
  const masks = new Set()
  const result = { id, denied: () => [...new Set([...masks].flat())].sort(), ctx: { tools: {
    restrict(filter) {
      assert.deepEqual(Object.keys(filter), ['deny'], 'never add permission through allow/include')
      masks.add(filter.deny)
      events('tools/change')
      return () => { masks.delete(filter.deny); events('tools/change') }
    },
  } } }
  agents.push(result)
  events('agent/created', { agent: result })
  return result
}
const call = async (path, method = 'GET', body, principal = 'owner') => {
  const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : [])
  Object.assign(req, { method, socket: { remoteAddress: '127.0.0.1' }, headers: { host: 'localhost' } })
  const result = {}
  await routes.get(`/api/custom-tool-studio/${path}`).handler(req, {
    writeHead(status) { result.status = status },
    end(text) { result.body = JSON.parse(text) },
  }, { principal: { kind: principal } })
  return result
}
const tick = () => new Promise((resolve) => setImmediate(resolve))

try {
  const custom = store.create({ name: 'my_custom', description: 'Custom fixture', code: 'def run(args): return {}' })
  const a = agent('a')
  const b = agent('b')
  store.saveSettings({ unlockMode: true })
  apply(ctx)
  const first = await call('catalog')
  assert.equal(first.status, 200)
  const pluginRow = first.body.plugins.find(({ id }) => id === 'some-plugin').tools[0]
  const builtinRow = first.body.builtin.find(({ name }) => name === builtin)
  assert.equal(first.body.unknown.find(({ name }) => name === unknown.name).visibility, undefined)
  assert.equal(first.body.plugins.find(({ id }) => id === 'dsh-custom-tool-studio').tools[0].visibility, undefined)
  assert.deepEqual(a.denied(), [custom.name], 'defaults preserve external visibility')
  const policy = (page, row, patch, principal) => call('visibility', 'POST', { page, id: row.visibility.id, ...patch }, principal)
  assert.equal((await policy('plugins', pluginRow, { enabled: false }, 'guest')).status, 403)
  assert.equal((await policy('builtin', pluginRow, { enabled: false })).status, 404)
  assert.equal((await policy('plugins', pluginRow, { enabled: 'false' })).status, 400)
  const pages = await call('settings', 'POST', { forceVisiblePages: { plugins: false, mcp: false } })
  assert.deepEqual(pages.body.settings.forceVisiblePages, { custom: false, plugins: false, builtin: true, mcp: false })
  await call('settings', 'POST', { forceVisiblePages: { custom: true, builtin: false } })
  assert.deepEqual(a.denied(), [plugin, builtin].sort())
  const unlock = (agent, action, tool) => tools.get('custom_tool_unlock').execute({ action, tool }, { agent })
  assert.match((await unlock(a, 'list')).summary, /feature_tool · 未解锁/)
  assert.equal((await unlock(a, 'unlock', plugin)).ok, true)
  assert.deepEqual(a.denied(), [builtin])
  assert.deepEqual(b.denied(), [plugin, builtin].sort())
  assert.equal((await unlock(a, 'lock', plugin)).ok, true)
  assert.deepEqual(a.denied(), b.denied())
  await policy('plugins', pluginRow, { alwaysVisible: true })
  assert.deepEqual(b.denied(), [builtin])
  await policy('plugins', pluginRow, { enabled: false })
  assert.deepEqual(b.denied(), [plugin, builtin].sort())
  assert.equal((await unlock(a, 'unlock', plugin)).ok, false, 'disabled wins over forced visibility')
  await call('settings', 'POST', { unlockMode: false })
  assert.deepEqual(a.denied(), [plugin], 'global disable survives turning off unlock mode')
  await call('settings', 'POST', { unlockMode: true, forceVisiblePages: { custom: false } })
  assert.equal((await call('visibility', 'POST', { page: 'custom', id: custom.id, alwaysVisible: true })).status, 200)
  assert.equal(createStore(dir).get(custom.id).alwaysVisible, true)
  await call('set-enabled', 'POST', { id: custom.id, enabled: false })
  assert.equal(tools.get(custom.name), undefined, 'custom disable unregisters even when pinned')
  await policy('builtin', builtinRow, { alwaysVisible: true })

  // A reconnect can publish "connected" after the definition appears.
  const dropRemote = tools.include({ getAll: () => [remote] })
  instances.set('fixture', { instance: { ready: Promise.resolve({ registers: (value) => value === remote }) } })
  await tick()
  connected = true
  notifyMcp()
  await tick()
  assert.deepEqual(a.denied(), [plugin, remote.name].sort(), 'MCP status reconciles without a page reload')
  const mcpRow = (await call('catalog')).body.mcp[0].tools[0]
  assert.equal((await unlock(a, 'unlock', remote.name)).ok, true)
  assert.ok(createStore(dir).unlocks('a').tools.includes(mcpRow.visibility.id))
  assert.ok(!createStore(dir).unlocks('b').tools.includes(mcpRow.visibility.id))
  assert.equal(createStore(dir).visibilityRules()[pluginRow.visibility.id].enabled, false)
  const c = agent('a')
  assert.ok(!c.denied().includes(remote.name), 'reopened session restores exact external id')
  assert.deepEqual(a.denied(), [], 'recreated agent releases the old mask')

  tools.layers.scoped.set(scope, onlyScope)
  const collision = await call('catalog')
  assert.equal(collision.body.plugins.find(({ id }) => id === 'some-plugin').tools[0].visibility, undefined)
  assert.equal((await policy('plugins', pluginRow, { enabled: true })).status, 404)
  assert.ok(!b.denied().includes(plugin), 'ambiguous names are not masked')
  tools.layers.scoped.delete(scope)
  removePlugin()
  setup('another-plugin', false, plugin)
  dropRemote()
  const renamedOwner = (await call('catalog')).body.plugins.find(({ id }) => id === 'another-plugin').tools[0].visibility
  assert.notEqual(renamedOwner.id, pluginRow.visibility.id)
  assert.equal(renamedOwner.enabled, true, 'persisted disable does not follow a different provider')
  assert.ok(!b.denied().includes(remote.name))
  console.log('ALL PASS — owner-only switches, provenance, page defaults, precedence, reconnect, per-session unlock and persistence')
} finally {
  for (const dispose of effects.reverse()) dispose?.()
  stopObserver()
  await tick()
  rmSync(dir, { recursive: true, force: true })
}
