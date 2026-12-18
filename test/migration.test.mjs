import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { createStore } from '../lib/store.js'

const root = mkdtempSync(join(tmpdir(), 'cts-migration-'))
const previousDir = process.env.DSH_CUSTOM_TOOLS_DIR
process.env.DSH_CUSTOM_TOOLS_DIR = root
const store = createStore(root)
const disposers = []
try {
  const old = store.createPack({ name: 'old server' })
  const mixed = store.createPack({ name: 'old server and Python' })
  const empty = store.createPack({ name: 'normal empty pack' })
  const tool = store.create({
    name: 'python_migration', description: 'Regression fixture',
    code: 'def run(args): return {"ok": True}', packId: mixed.id, dangerous: true,
  })
  store.setUnlocks('session-test', { packs: [old.id, mixed.id] })
  store.saveSettings({ unlockMode: true })
  const priorPacks = JSON.stringify({ version: 1, packs: [
    { ...old, mcpServerId: 'm_legacy' }, { ...mixed, mcpServerId: 'm_mixed' }, empty,
  ] })
  writeFileSync(store.paths.packs, priorPacks)
  const oldConfig = join(root, 'mcp.json')
  const priorConfig = '{"servers":[{"name":"legacy","command":"must-not-start"}]}\n'
  writeFileSync(oldConfig, priorConfig)

  const definitions = new Map()
  const routes = new Map()
  const listeners = new Map()
  let prompt
  const ctx = {
    logger: { warn: (message) => assert.fail(message) },
    tools: {
      get() { throw Object.assign(new Error('no root selected'), { name: 'ToolRegistryUnavailableError' }) },
      register(definition) {
        assert.ok(!definitions.has(definition.name))
        definitions.set(definition.name, definition)
        return () => definitions.delete(definition.name)
      },
    },
    webServer: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } },
    systemPrompt: { context(entry) { prompt = entry; return () => { prompt = undefined } } },
    effect(effect) { disposers.push(effect()) },
    on(event, listener) { listeners.set(event, listener); return () => listeners.delete(event) },
    get() {},
    inject() {},
  }
  apply(ctx)
  assert.deepEqual([...definitions.keys()].sort(), ['custom_tool_manage', 'custom_tool_unlock', tool.name])
  assert.ok([...routes.keys()].every((path) => !path.includes('/mcp/')))
  const manage = definitions.get('custom_tool_manage')
  assert.ok(manage.parameters.properties.action.enum.every((action) => !action.startsWith('mcp_')))
  assert.equal((await manage.execute({ action: 'mcp_list' }, {})).ok, false)
  const decision = await listeners.get('tools/pre-execute')({ name: tool.name }, async () => ({ kind: 'allow' }))
  assert.equal(decision.kind, 'ask')
  assert.match(prompt.text(), /old server and Python/)
  assert.doesNotMatch(prompt.text(), /- old server（/)

  const listRoute = routes.get('/api/custom-tool-studio/list')
  const request = { method: 'GET', socket: { remoteAddress: '127.0.0.1' }, headers: { host: '127.0.0.1' } }
  async function list(...peer) {
    const result = {}
    await listRoute.handler(request, {
      writeHead(status) { result.status = status },
      end(text) { result.body = JSON.parse(text) },
    }, ...peer)
    return result
  }
  assert.equal((await list(undefined)).status, 403)
  assert.equal((await list({ principal: { kind: 'guest' } })).status, 403)
  assert.equal((await list()).status, 200, 'old WebServer passes only request and response')
  const listed = await list({ principal: { kind: 'owner' } })
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.body.packs.map((pack) => pack.id), [mixed.id, empty.id])
  assert.ok(listed.body.packs.every((pack) => !('mcpServerId' in pack)))
  assert.ok(Object.keys(listed.body).every((key) => !key.startsWith('mcp')))
  assert.equal(listed.body.tools[0].packId, mixed.id)
  assert.equal(listed.body.tools[0].registered, true)
  assert.deepEqual(store.unlocks('session-test').packs, [old.id, mixed.id])
  assert.equal(readFileSync(oldConfig, 'utf8'), priorConfig)
  assert.equal(readFileSync(store.paths.packs, 'utf8'), priorPacks)
  assert.throws(() => store.updatePack(old.id, { name: 'hidden' }), /不存在/)
  const newPack = store.createPack({ name: old.name })
  assert.equal(store.findPackByName(old.name).id, newPack.id)
  assert.equal(JSON.parse(readFileSync(store.paths.packs, 'utf8')).packs[0].mcpServerId, 'm_legacy')
  assert.equal(store.updatePack(mixed.id, { tools: [] }).id, mixed.id)
  assert.ok(store.getPack(mixed.id), 'edited legacy pack remains visible even after its tools are moved out')
  assert.equal(readFileSync(oldConfig, 'utf8'), priorConfig)
  console.log('ALL PASS — rootless registration, Python approval, owner routes, and retained legacy data')
} finally {
  for (const dispose of disposers.reverse()) dispose?.()
  if (previousDir === undefined) delete process.env.DSH_CUSTOM_TOOLS_DIR
  else process.env.DSH_CUSTOM_TOOLS_DIR = previousDir
  rmSync(root, { recursive: true, force: true })
}
