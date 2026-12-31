// Optional real-host smoke test: run with DSH's bundled Node and DSH_INSTALL_DIR.
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { readToolCatalog } from '../lib/catalog.js'
import { toolProvenance } from '../lib/provenance.js'

const install = process.env.DSH_INSTALL_DIR
assert.ok(install, 'DSH_INSTALL_DIR is required')
const require = createRequire(join(install, 'package.json'))
const { boot, createRuntimeResolution, loadOverlayPatches, PluginPackages } = require('@deepseek-ai/dsh-app-boot')
const dir = await mkdtemp(join(tmpdir(), 'cts-origin-'))
let ctx
try {
  await writeFile(join(dir, 'package.json'), '{"name":"cts-fixture-provider"}')
  await writeFile(join(dir, 'fixture.mjs'), `
    export const inject = ['tools']
    export function apply(ctx) {
      ctx.tools.register({ name: 'fixture_tool', description: 'fixture', parameters: {},
        output: { schema: { type: 'object' }, render() { return [] } },
        execute() { throw Error('catalog must not execute tools') } })
    }
  `)
  const shipped = loadOverlayPatches('cts-test', require.resolve('@deepseek-ai/dsh-base/cordis.patch.yml'))
  const ids = new Set(['tools', 'tool-todo', 'tool-registry-native'])
  const baseRows = shipped.flatMap((patch) => patch.insert ?? []).filter((row) => ids.has(row.id))
  assert.equal(baseRows.length, ids.size)
  baseRows.push({ id: 'third', name: pathToFileURL(join(dir, 'fixture.mjs')).href })
  const config = join(dir, 'cordis.yml')
  await writeFile(config, '[]')
  const observerModule = new URL('../lib/provenance.js', import.meta.url).href
  // The desktop imports profile bundles concurrently. Hold the observer module
  // so a fast native import can no longer accidentally make this smoke test pass.
  const observer = join(dir, 'observer.mjs')
  await writeFile(observer, `
    await new Promise(resolve => setTimeout(resolve, 300))
    export * from ${JSON.stringify(observerModule)}
  `)
  const patches = loadOverlayPatches('cts-test', fileURLToPath(new URL('../cordis.patch.yml', import.meta.url)))
  const studioRows = patches.find((patch) => patch.insert?.some((row) => row.id === 'custom-tool-studio')).insert
  studioRows.find((row) => row.id === 'custom-tool-studio-provenance').name = pathToFileURL(observer).href
  studioRows.find((row) => row.id === 'custom-tool-studio').disabled = true
  const resolution = await createRuntimeResolution({ installAnchor: join(install, 'package.json'), home: dir })
  ctx = await boot('cts-test', config, [{ insert: baseRows }, ...patches], async (root) => {
    root.provide('systemPrompt', { tools() {} })
    root.provide('sessionProjections', { register() {} })
    await root.plugin(PluginPackages, { resolution })
  }, pathToFileURL(install + sep).href)
  const raw = ctx.get('tools')
  assert.deepEqual(raw.getAll().map(({ name }) => name).sort(), ['fixture_tool', 'todo_write'])
  const manageable = []
  const result = readToolCatalog({ raw, registry: raw, custom: new Set(), studio: new Set(), provenance: toolProvenance(raw),
    onControllable: ({ page, name }) => manageable.push([page, name]) })
  const evidence = {
    builtin: result.builtin.map(({ name }) => name),
    plugins: result.plugins.map(({ id, tools }) => [id, tools.map(({ name }) => name)]),
    unknown: result.unknown.map(({ name }) => name),
  }
  console.log(JSON.stringify(evidence))
  assert.deepEqual(evidence, { builtin: ['todo_write'], plugins: [['cts-fixture-provider', ['fixture_tool']]], unknown: [] })
  assert.deepEqual(manageable.sort(), [['builtin', 'todo_write'], ['plugins', 'fixture_tool']])
  console.log('Real runtime exposes both verified registrations for visibility control')
} finally {
  try { await ctx?.fiber.dispose() } finally { await rm(dir, { recursive: true, force: true }) }
}
