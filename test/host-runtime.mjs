// Optional integration test against the installed DSH. Never boots a real profile.
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createStore } from '../lib/store.js'

const install = process.env.DSH_INSTALL_DIR
assert.ok(install, 'DSH_INSTALL_DIR is required')
const require = createRequire(join(install, 'package.json'))
const { boot, createRuntimeResolution, loadOverlayPatches, loadProfileDirectory, PluginPackages } = require('@deepseek-ai/dsh-app-boot')
const base = loadOverlayPatches('cts-test', require.resolve('@deepseek-ai/dsh-base/cordis.patch.yml'))
const ids = new Set(['tools', 'tool-todo', 'tool-registry-native', 'system-prompt'])
const rows = base.flatMap(({ insert }) => insert ?? []).filter(({ id }) => ids.has(id))
assert.equal(rows.length, ids.size)
rows.push({ id: 'webserver', name: '@deepseek-ai/dsh-host-webserver', config: { host: '127.0.0.1', port: 0 } })
const dir = await mkdtemp(join(tmpdir(), 'cts-host-'))
const previousDir = process.env.DSH_CUSTOM_TOOLS_DIR
let ctx
try {
  process.env.DSH_CUSTOM_TOOLS_DIR = dir
  const store = createStore(dir)
  const pack = store.createPack({ name: 'Fixture pack' })
  const tool = store.create({
    name: 'cts_fixture_echo', description: 'Python registration fixture', packId: pack.id,
    parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    code: 'def run(args):\n    return {"text": args["text"]}\n',
  })
  const dangerous = store.create({
    name: 'cts_fixture_danger', description: 'Approval fixture', dangerous: true,
    code: 'def run(args):\n    raise Exception("must not dispatch without approval")\n',
  })
  const profileDir = join(dir, 'profiles', 'cts-test')
  const nodeModules = join(profileDir, 'node_modules')
  const packageName = 'dsh-custom-tool-studio'
  const source = fileURLToPath(new URL('../', import.meta.url))
  await mkdir(nodeModules, { recursive: true })
  await symlink(source, join(nodeModules, packageName), process.platform === 'win32' ? 'junction' : 'dir')
  await writeFile(join(profileDir, 'package.json'), JSON.stringify({
    name: 'cts-test-profile', dependencies: { [packageName]: `link:${source}` },
    dsh: { profile: { bundles: [packageName] } },
  }))
  const config = join(profileDir, 'cordis.yml')
  await writeFile(config, '[]')
  const installAnchor = join(install, 'package.json')
  const profile = loadProfileDirectory('cts-test', profileDir, installAnchor, { userLayer: false })
  assert.deepEqual(profile.skippedBundles, [])
  assert.deepEqual(profile.layers.map(({ packageName }) => packageName), ['dsh-custom-tool-studio'])
  const patches = profile.layers.flatMap(({ patches }) => patches)
  // boot() uses one resolution base for bare modules. Keep shipped rows anchored
  // to the installation and resolve linked exports from the isolated profile.
  const profileRequire = createRequire(join(profileDir, 'package.json'))
  for (const patch of patches) for (const row of patch.insert ?? []) {
    if (row.name === packageName || row.name?.startsWith(`${packageName}/`)) {
      row.name = pathToFileURL(profileRequire.resolve(row.name)).href
    }
  }
  const resolution = await createRuntimeResolution({ installAnchor, profile, home: dir })
  ctx = await boot('cts-test', config, [{ insert: rows }, ...patches], async (root) => {
    root.provide('sessionProjections', { register() {} })
    // Synthetic identities for this isolated, randomly bound HTTP listener only.
    root.on('webserver/authorize', (request) => {
      const kind = request.headers['x-cts-test-role']
      return kind === undefined ? { kind: 'deny', status: 401 } : {
        kind: 'allow', peer: { principal: { kind }, signal: request.signal },
      }
    })
    await root.plugin(PluginPackages, { resolution })
  }, pathToFileURL(install + sep).href)

  const tools = ctx.get('tools')
  assert.deepEqual(tools.getAll().map(({ name }) => name).sort(), [
    dangerous.name, tool.name, 'custom_tool_manage', 'custom_tool_unlock', 'todo_write',
  ])
  const origin = ctx.get('webServer').getOrigin()
  const request = (path, role, options) => fetch(`${origin}/api/custom-tool-studio/${path}`, {
    ...options, headers: { ...options?.headers, 'x-cts-test-role': role },
  })
  assert.equal((await fetch(`${origin}/api/custom-tool-studio/list`)).status, 401)
  assert.equal((await request('list', 'guest')).status, 403)
  const listResponse = await request('list', 'owner')
  assert.equal(listResponse.status, 200)
  const list = await listResponse.json()
  assert.deepEqual(list.tools.map(({ name, registered }) => [name, registered]).sort(), [[dangerous.name, true], [tool.name, true]])
  assert.equal(list.packs[0].id, pack.id)
  const catalogResponse = await request('catalog', 'owner')
  assert.equal(catalogResponse.status, 200)
  const catalog = await catalogResponse.json()
  assert.ok(catalog.builtin.some(({ name }) => name === 'todo_write'))

  const execute = async (name, args) => (await tools.execute({
    calls: [{ type: 'tool-call', id: `fixture-${name}`, name, arguments: JSON.stringify(args) }],
    signal: new AbortController().signal,
  })).results[0].result
  const managed = await execute('custom_tool_manage', { action: 'list' })
  assert.equal(managed.isError, false, JSON.stringify(managed))
  assert.match(JSON.stringify(managed), /cts_fixture_echo/)
  const echo = await execute(tool.name, { text: 'real-host' })
  assert.equal(echo.isError, false, JSON.stringify(echo))
  assert.equal(echo.value.ok, true, JSON.stringify(echo))
  assert.deepEqual(JSON.parse(echo.value.content), { text: 'real-host' })
  const blocked = await execute(dangerous.name, {})
  assert.equal(blocked.isError, true, JSON.stringify(blocked))
  assert.doesNotMatch(JSON.stringify(blocked), /must not dispatch without approval/)
  assert.match(JSON.stringify(blocked), /approv/i)
  console.log('PASS — real host registration, Python execution, owner routes, catalog and approval denial')
} finally {
  try { await ctx?.fiber.dispose() } finally {
    if (previousDir === undefined) delete process.env.DSH_CUSTOM_TOOLS_DIR
    else process.env.DSH_CUSTOM_TOOLS_DIR = previousDir
    await rm(dir, { recursive: true, force: true })
  }
}
