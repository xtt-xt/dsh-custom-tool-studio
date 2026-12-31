import assert from 'node:assert/strict'
import { readManagedMcpOwners, readToolCatalog } from '../lib/catalog.js'
import { makeProviderResolver, observeToolService, toolProvenance } from '../lib/provenance.js'

const tool = (name, description = '') => ({ name, description, execute() { throw new Error('catalog must not execute tools') }, parameters: {} })
const custom = tool('custom')
const manage = tool('custom_tool_manage', 'Manage')
const shadow = tool('custom', 'Unrelated same-name definition')
const confirmedBuiltin = tool('run_code')
const unrelatedBuiltinName = tool('run_code', 'Not the host transport')
const included = tool('from_include')
const scoped = tool('scoped_hidden')
const binding = tool('root_binding')
const wrapper = { ...scoped, origin: scoped }
const scope = {}
const layer = (tools, includes = []) => ({ tools: new Map(tools.map((entry) => [entry.name, entry])), includes: new Set(includes) })
class PtcRegistry {
  get(name) { return name === 'run_code' ? confirmedBuiltin : undefined }
  bindings(view) { assert.equal(view, scope); return [binding] }
}
const ptc = new PtcRegistry()
const raw = {
  layers: {
    global: layer([custom, manage, unrelatedBuiltinName], [{ getAll() { throw new Error('broken inclusion') } }]),
    scoped: new Map([[scope, layer([shadow, scoped], [{ getAll(view) { assert.equal(view, scope); return [included] } }])]]),
  },
  registrations: { getAll() { return [custom, scoped, included] } },
  selectBaseRoot(view) { return view === scope ? ptc : undefined },
}
const result = readToolCatalog({
  raw,
  registry: { getAll: () => [wrapper, confirmedBuiltin, { ...manage, origin: manage }] },
  custom: new Set([custom]), studio: new Set([manage]), PtcRegistry,
})
assert.equal(result.partial, true)
assert.deepEqual(result.plugins, [{ id: 'dsh-custom-tool-studio', title: 'dsh-custom-tool-studio', tools: [{ name: 'custom_tool_manage', description: 'Manage' }] }])
assert.deepEqual(result.builtin, [{ name: 'run_code', description: '' }])
assert.deepEqual(result.unknown, [
  { name: 'custom', description: 'Unrelated same-name definition' },
  { name: 'from_include', description: '' },
  { name: 'root_binding', description: '' },
  { name: 'run_code', description: 'Not the host transport' },
  { name: 'scoped_hidden', description: '' },
])

assert.deepEqual(readToolCatalog({ registry: { getAll: () => [scoped] }, custom: new Set(), studio: new Set() }), {
  partial: true, mcpAvailable: false, mcp: [], plugins: [], builtin: [], unknown: [{ name: 'scoped_hidden', description: '' }],
})
assert.deepEqual(readToolCatalog({ registry: { getAll() { throw new Error('no root') } }, custom: new Set(), studio: new Set() }), {
  partial: true, mcpAvailable: false, mcp: [], plugins: [], builtin: [], unknown: [],
})
const global = layer([])
class ToolsService {
  constructor() { this.layers = { global, scoped: new Map() } }
  ownLayer() { return this.layers.global }
  register(entry) {
    if (global.tools.has(entry.name)) throw Error('duplicate')
    global.tools.set(entry.name, entry)
    return this.disposer = () => global.tools.delete(entry.name)
  }
  include(registry) {
    global.includes.add(registry)
    return this.disposer = () => global.includes.delete(registry)
  }
}
const live = new ToolsService()
const hostDefinition = tool('host_sample')
const pluginDefinition = tool('plugin_sample')
const excluded = tool('old_without_provenance')
live.register(excluded)
const table = new Map([
  ['host', { name: 'host', dir: '/mock/node_modules/@host/core' }],
  ['extension', { name: 'extension', dir: '/mock/profile/extension' }],
])
const packages = {
  packageOf: (spec) => table.get(spec),
  resolution: { entries: [{ name: 'host', scope: 'installation', packageDir: '/mock/node_modules/@host/core' }] },
}
const providerOf = makeProviderResolver({ get: () => packages })
const stop = observeToolService(live, providerOf)
const caller = (name) => ({ fiber: { entry: { options: { name }, parent: { tree: { ctx: { baseUrl: 'file:///mock' } } } } } })
live.ctx = caller('host')
const dropHost = live.register(hostDefinition)
assert.equal(dropHost, live.disposer, 'retain exact host disposer')
const dynamic = [pluginDefinition]
const registry = { getAll: () => dynamic }
assert.equal(live.include(registry), live.disposer)
dynamic.push(tool('refreshed_binding'))
live.ctx = caller('extension')
assert.throws(() => live.register(hostDefinition), /duplicate/)
const dropPlugin = live.register(tool('foreign'))
const snapshot = () => readToolCatalog({ raw: live, custom: new Set(), studio: new Set(), provenance: toolProvenance(live) })
assert.deepEqual(snapshot().builtin.map(({ name }) => name), ['host_sample'])
assert.deepEqual(snapshot().plugins.map(({ id, tools }) => [id, tools.map(({ name }) => name)]), [
  ['extension', ['foreign']], ['host', ['plugin_sample', 'refreshed_binding']],
])
assert.deepEqual(snapshot().unknown.map(({ name }) => name), ['old_without_provenance'])
dropHost()
dropPlugin()
live.register(hostDefinition)
assert.deepEqual(snapshot().builtin, [])
assert.equal(snapshot().plugins[0].tools[0].name, 'host_sample', 'reusing the object after disposal uses the new live owner')
stop()
assert.equal(live.register, ToolsService.prototype.register)
assert.equal(live.include, ToolsService.prototype.include)
assert.equal(snapshot().plugins.length, 0)

const remoteA = tool('mcp__alpha__same', 'First server')
const remoteB = tool('registered_alias', 'Second server')
const fake = tool('mcp__alpha__forged')
const makeRecord = (def) => ({ instance: { ready: Promise.resolve({ registers: (value) => value === def }) } })
const instances = new Map([['alpha', makeRecord(remoteA)], ['beta', makeRecord(remoteB)]])
const manager = {
  [Symbol.for('cordis.original')]: { instances },
  list: () => ['beta', 'alpha'].map((name) => ({ name, status: { state: 'connected' }, authorization: { authorizationUrl: 'not-for-wire' } })),
  probe() { assert.fail('inventory must never probe') },
}
const owners = await readManagedMcpOwners(manager)
const mcpCatalog = () => readToolCatalog({
  registry: { getAll: () => [fake, remoteB, remoteA, { ...remoteA, origin: remoteA }] },
  studio: new Set(), custom: new Set(), mcpOwners: owners,
})
assert.equal(mcpCatalog().mcpAvailable, true)
assert.deepEqual(mcpCatalog().mcp, [
  { id: 'alpha', title: 'alpha', tools: [{ name: remoteA.name, description: remoteA.description }] },
  { id: 'beta', title: 'beta', tools: [{ name: remoteB.name, description: remoteB.description }] },
])
assert.deepEqual(mcpCatalog().unknown, [{ name: fake.name, description: '' }], 'names do not prove MCP ownership')
instances.set('alpha', makeRecord(remoteA))
assert.deepEqual(mcpCatalog().mcp.map(({ id }) => id), ['beta'], 'old handle cannot attribute after instance replacement')
assert.equal(await readManagedMcpOwners({ list: () => [] }), undefined, 'incompatible manager is not an empty snapshot')
assert.deepEqual(await readManagedMcpOwners({ instances, list: () => [{ name: 'alpha', status: { state: 'disabled' } }] }), [])

console.log('ALL PASS: identity, scope, redaction, unavailable roots, registration provenance, MCP grouping and unload')
