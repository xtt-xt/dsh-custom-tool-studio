import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const fails = []
const check = (label, condition, extra) => {
  console.log(`${condition ? 'PASS' : 'FAIL'} ${label}${extra === undefined ? '' : ` -> ${extra}`}`)
  if (!condition) fails.push(label)
}

const ReactStub = {
  createElement: (type, props, ...children) => ({
    type,
    props: {
      ...(props ?? {}),
      children: children.length === 0 ? undefined : children.length === 1 ? children[0] : children,
    },
  }),
  Fragment: Symbol('Fragment'),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => {}],
  useRef: (initial) => ({ current: initial }),
  useId: () => 'test-id',
  useCallback: (fn) => fn,
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useSyncExternalStore: () => 0,
}

let captured = null
const sandbox = {
  window: {
    __ModuleLoader__: {
      load({ factory }) {
        captured = factory((name) => (name === 'react' ? ReactStub : (() => {})))
      },
    },
    console,
  },
  fetch: async (path, opts) => {
    requests.push({ path, opts })
    return { ok: true, json: async () => ({ tools: [], packs: [] }) }
  },
  console,
  AbortController,
}
const requests = []
vm.createContext(sandbox)
vm.runInContext(source, sandbox, { filename: 'client.js' })

/** Render a node tree, invoking function components and every child. */
function render(node) {
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(render)
  if (typeof node.type === 'function') return render(node.type(node.props))
  return {
    type: node.type,
    props: { ...node.props, children: render(node.props?.children) },
  }
}

/** Depth-first collect rendered element nodes matching a predicate. */
function collect(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collect(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  const children = node.props?.children
  if (children !== undefined) collect(children, predicate, out)
  return out
}

const cls = (node) => node?.props?.className ?? ''
const textOf = (node) => {
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node?.props?.children !== undefined) return textOf(node.props.children)
  return ''
}

const { SettingsDialog, StudioPage, CatalogPanel, ToolList, PackEditorDialog, DeletePackDialog, EditorDialog, groupTools } = captured?.__test ?? {}
check('SettingsDialog exported for test', typeof SettingsDialog === 'function')
check('pack components exported for test', typeof ToolList === 'function' && typeof PackEditorDialog === 'function' && typeof DeletePackDialog === 'function' && typeof groupTools === 'function')
const t = (key) => key

const apiCalls = []
const api = {
  saveSettings: async (patch) => {
    apiCalls.push(patch)
    return { settings: { ...patch } }
  },
}

// --- default settings ------------------------------------------------------
let tree
try {
  tree = render(SettingsDialog({ t, api, settings: { approveCreate: false, approveUpdate: false, approveDelete: true },
    storePath: 'example/custom-tools', pythonVersion: '3.13', onClose() {}, onSaved() {} }))
  check('SettingsDialog renders without throwing', true)
} catch (error) {
  check('SettingsDialog renders without throwing', false, error.message)
}

check('renders the dialog shell', collect(tree, (node) => cls(node).split(' ').includes('cts-dialog')).length === 1)
check('renders the modal backdrop', collect(tree, (node) => cls(node) === 'cts-backdrop').length === 1)
check('dialog has role=dialog', collect(tree, (node) => node?.props?.role === 'dialog').length === 1)
check('dialog has a close button', collect(tree, (node) => cls(node).includes('cts-dialogClose')).length === 1)
check('title comes from the dictionary', textOf(collect(tree, (node) => cls(node) === 'cts-dialogTitle')[0]) === 'settings.title')
check('settings retains diagnostics and the approval boundary', ['example/custom-tools', 'python.ready', 'settings.approvalNote'].every((part) => textOf(tree).includes(part)))

const switches = collect(tree, (node) => node?.props?.role === 'switch')
check('five global switches', switches.length === 5, String(switches.length))
const states = switches.map((node) => node.props['aria-checked'])
check(
  'defaults: unlock off, ungrouped off, create off, update off, delete on',
  switches.length === 5 && JSON.stringify(states) === JSON.stringify(['false', 'false', 'false', 'false', 'true']),
  states.join(','),
)

const labels = collect(tree, (node) => cls(node) === 'cts-switchLabel').map(textOf)
check(
  'switch labels',
  labels.join('|') === 'settings.unlockMode|settings.allowUngroupedUnlock|settings.approveCreate|settings.approveUpdate|settings.approveDelete',
  labels.join('|'),
)
const hints = collect(tree, (node) => cls(node) === 'cts-switchHint').map(textOf)
check('switch hints', hints.length === 5 && hints[0] === 'settings.unlockModeHint', hints.join('|'))

const footerButtons = collect(tree, (node) => node?.type === 'button' && (cls(node).includes('cts-primary') || cls(node).includes('cts-ghost')))
check('footer has exactly cancel + save', footerButtons.length === 2, String(footerButtons.length))
const saveButton = footerButtons.find((node) => cls(node).includes('cts-primary'))
check('save is the primary button', saveButton !== undefined && textOf(saveButton) === 'settings.save', saveButton === undefined ? '' : textOf(saveButton))
check('cancel uses the shared label', footerButtons.some((node) => textOf(node) === 'editor.cancel'))

// --- all off / untrusted ---------------------------------------------------
const allOff = render(SettingsDialog({
  t,
  api,
  settings: { unlockMode: false, allowUngroupedUnlock: false, approveCreate: false, approveUpdate: false, approveDelete: false },
  onClose() {},
  onSaved() {},
}))
const offStates = collect(allOff, (node) => node?.props?.role === 'switch').map((node) => node.props['aria-checked'])
check('all-off renders five "false"', offStates.length === 5 && offStates.every((value) => value === 'false'), offStates.join(','))

const untrusted = render(SettingsDialog({ t, api, settings: 'nonsense', onClose() {}, onSaved() {} }))
const untrustedStates = collect(untrusted, (node) => node?.props?.role === 'switch').map((node) => node.props['aria-checked'])
check(
  'untrusted settings fall back to defaults',
  JSON.stringify(untrustedStates) === JSON.stringify(['false', 'false', 'false', 'false', 'true']),
  untrustedStates.join(','),
)

const allOn = render(SettingsDialog({
  t,
  api,
  settings: { unlockMode: true, allowUngroupedUnlock: true, approveCreate: true, approveUpdate: true, approveDelete: true },
  onClose() {},
  onSaved() {},
}))
const onStates = collect(allOn, (node) => node?.props?.role === 'switch').map((node) => node.props['aria-checked'])
check('all-on renders five "true"', onStates.length === 5 && onStates.every((value) => value === 'true'), onStates.join(','))

// --- page header -----------------------------------------------------------
const locale = {
  bind: () => (key) => key,
  register: () => () => {},
  getSnapshot: () => ({ active: 'zh', revision: 1 }),
  subscribe: () => () => {},
}
const pageTree = render(StudioPage({ locale, api }))
const header = collect(pageTree, (node) => cls(node) === 'cts-headerActions')[0]
check('page header renders', header !== undefined)
const headerButtons = collect(header, (node) => node?.type === 'button')
check('header has settings / refresh / new-pack / new-tool', headerButtons.length === 4, String(headerButtons.length))
check('settings button is first', headerButtons.length === 4 && textOf(headerButtons[0]) === 'settings.button', headerButtons.map(textOf).join('|'))
check('new-pack button comes before new-tool', headerButtons.length === 4 && textOf(headerButtons[2]) === 'page.createPack', headerButtons.map(textOf).join('|'))
check('new-tool button is last', textOf(headerButtons[headerButtons.length - 1]) === 'page.create')
check('primary button carries the inverse label class', cls(headerButtons[headerButtons.length - 1]) === 'cts-primary')
check('every tab starts with the same compact list toolbar', collect(pageTree, (node) => node.props?.role === 'tabpanel').every((panel) => {
  const [toolbar] = collect(panel, (node) => cls(node) === 'cts-listHeader')
  return toolbar && collect(toolbar, (node) => cls(node) === 'cts-visibilityPage').length === 1
    && collect(toolbar, (node) => cls(node) === 'cts-visuallyHidden').some((node) => textOf(node) === 'visibility.pageHint')
}))
check('page omits introductory copy and keeps diagnostics out of the list', !['page.subtitle', 'footnote.store', 'list.empty.sample'].some((part) => textOf(pageTree).includes(part)))
const tabs = collect(pageTree, (node) => node.props?.role === 'tab')
check('four catalog tabs, custom tools selected', tabs.map(textOf).join('|') === 'catalog.custom|catalog.plugins|catalog.builtin|catalog.mcp' && tabs[0].props['aria-selected'] === true)
const tabList = collect(pageTree, (node) => node.props?.role === 'tablist')[0]
const focused = []
tabList.props.ref.current = { children: tabs.map((tab) => ({ focus: () => focused.push(textOf(tab)) })) }
for (const key of ['End', 'ArrowLeft', 'ArrowRight', 'Home']) tabList.props.onKeyDown({ key, preventDefault() {} })
check('keyboard navigation includes MCP at the end and wraps left from the first tab', focused.join('|') === 'catalog.mcp|catalog.mcp|catalog.plugins|catalog.custom')

const catalog = {
  partial: true,
  builtin: [{ name: 'run_code' }],
  plugins: [{ id: 'studio', title: 'Studio plugin', tools: [{ name: 'custom_tool_manage', description: 'Manage' }] }],
  unknown: [{ name: 'not_attributed' }],
  mcpAvailable: true,
  mcp: [
    { id: 'alpha', title: 'Alpha', tools: [{ name: 'first_mcp' }] },
    { id: 'beta', title: 'Beta', tools: [{ name: 'second_mcp' }] },
  ],
}
const catalogPanel = (tab, state = { catalog }) => render(CatalogPanel({ t, tab, state }))
const pluginPanel = catalogPanel('plugins')
const pluginCards = collect(pluginPanel, (node) => node.type === 'details')
check('plugin groups share card styling, with unknown separate and collapsed', pluginCards.length === 2 && pluginCards.every((node) => cls(node).split(' ').includes('cts-card')) && pluginCards[0].props.open === true && pluginCards[1].props.open !== true)
check('unknown source card uses only a label and count', collect(pluginCards[1], (node) => node.type === 'summary').map(textOf).join('') === 'catalog.unknownlist.count')
const unknownOnly = catalogPanel('plugins', { catalog: { ...catalog, plugins: [] } })
check('unknown-only results do not show an empty catalog', textOf(unknownOnly).includes('catalog.unknown') && !textOf(unknownOnly).includes('catalog.empty'))
const builtinPanel = catalogPanel('builtin')
const countT = (key) => ({ 'catalog.countWithUnknown': '{n} total, {unknown} unknown', 'list.count': '{n} total' }[key] ?? key)
const totalText = (tab) => textOf(collect(render(CatalogPanel({ t: countT, tab, state: { catalog } })), (node) => cls(node) === 'cts-listCount')[0])
check('directory totals distinguish unknown entries from confirmed tools', totalText('plugins') === '2 total, 1 unknown' && totalText('builtin') === '1 total')
check('catalog tabs use the same list header and tool row classes', [pluginPanel, builtinPanel].every((panel) => collect(panel, (node) => cls(node) === 'cts-listHeader').length === 1 && collect(panel, (node) => node.type === 'li' && cls(node) === 'cts-row').length > 0))
check('catalog contains descriptions and no management controls', textOf(pluginPanel).includes('Manage') && [pluginPanel, builtinPanel].every((panel) => collect(panel, (node) => node.type === 'button' || node.props?.role === 'switch').length === 0))
check('builtin has one always-visible card with only builtin rows', collect(builtinPanel, (node) => cls(node) === 'cts-card').length === 1 && collect(builtinPanel, (node) => node.type === 'details').length === 0 && textOf(builtinPanel).includes('run_code') && !textOf(builtinPanel).includes('custom_tool_manage'))
const groupedBuiltin = catalogPanel('builtin', { catalog: { ...catalog,
  builtin: ['new_builtin', 'grep', 'apply_patch', 'pwsh', 'read', 'todo_write', 'run_code'].map((name) => ({ name })),
  plugins: [{ id: 'plugin', tools: [{ name: 'web_fetch' }] }],
  unknown: [{ name: 'write' }],
} })
const builtinCards = collect(groupedBuiltin, (node) => node.type === 'details')
const builtinLabel = (card) => textOf(collect(card, (node) => cls(node) === 'cts-packName')[0])
const builtinNames = (card) => collect(card, (node) => cls(node) === 'cts-rowName').map(textOf).join(',')
check('builtin groups use functional categories and put unmatched tools last', builtinCards.map(builtinLabel).join('|') === ['file', 'file-search', 'terminal', 'task', 'code', 'other'].map((id) => `catalog.category.${id}`).join('|'))
check('builtin groups keep each tool exactly once without importing plugin or unknown names', builtinCards.map(builtinNames).join('|') === 'apply_patch,read|grep|pwsh|todo_write|run_code|new_builtin')
check('first builtin group defaults open and other groups can be expanded', builtinCards[0]?.props.open === true && builtinCards.slice(1).every((card) => card.props.open !== true))
check('categorized builtin rows still have no management controls', collect(groupedBuiltin, (node) => node.type === 'button' || node.props?.role === 'switch').length === 0)
const emptyBuiltin = catalogPanel('builtin', { catalog: { ...catalog, builtin: [] } })
check('empty builtin shows the empty message without any category', textOf(emptyBuiltin).includes('catalog.empty') && !textOf(emptyBuiltin).includes('catalog.category.'))
check('catalog errors have correct recovery copy', textOf(catalogPanel('builtin', { error: 'offline' })).includes('catalog.errorofflinestate.retry'))
check('refresh failure labels and retains an existing catalog', ['catalog.stale', 'catalog.partial', 'run_code'].every((text) => textOf(catalogPanel('builtin', { catalog, error: 'offline' })).includes(text)))
const mcpPanel = catalogPanel('mcp')
check('MCP has one read-only card per server and counts only its tools', collect(mcpPanel, (node) => node.type === 'details').map(builtinLabel).join('|') === 'Alpha|Beta' && totalText('mcp') === '2 total' && !textOf(mcpPanel).includes('not_attributed') && !textOf(pluginPanel).includes('first_mcp') && collect(mcpPanel, (node) => node.type === 'button' || node.props?.role === 'switch').length === 0)
check('MCP empty state differs from unsupported host', textOf(catalogPanel('mcp', { catalog: { ...catalog, mcp: [] } })).includes('catalog.mcpEmpty') && textOf(catalogPanel('mcp', { catalog: { ...catalog, mcpAvailable: false, mcp: [] } })).includes('catalog.mcpUnavailable'))
check('external tabs omit boilerplate and descriptions that are missing', !['catalog.scope', 'catalog.mcpScope'].some((part) => textOf(mcpPanel).includes(part))
  && collect(mcpPanel, (node) => cls(node) === 'cts-rowDesc').length === 0)

// Exercise the same Client registration and API binding used by the Web shell.
const registrations = []
const cleanups = []
captured.apply({
  get: (key) => (key === 'locale' ? locale : undefined),
  effect: (effect) => cleanups.push(effect()),
  slots: {
    inject: (_name, effect) => effect(),
    register: (options, component) => {
      const registration = { options, component }
      registrations.push(registration)
      return () => registrations.splice(registrations.indexOf(registration), 1)
    },
  },
})
const sidebar = registrations.find(({ options }) => options.name === 'sidebar.panellist')
const main = registrations.find(({ options }) => options.name === 'main')
check('sidebar panel id matches the main slot key', sidebar?.options.id === 'custom-tool-studio' && main?.options.key === sidebar.options.id)
check('main slot renders StudioPage', main?.component === StudioPage)
const mountedApi = main?.options.inject()?.api
await mountedApi?.list()
check('mounted studio reads the Python tools route', requests.length === 1 && requests[0].path === 'api/custom-tool-studio/list' && requests[0].opts.method === 'GET')
const signal = new AbortController().signal
await mountedApi?.catalog(signal)
check('catalog uses GET and a cancellable request', requests[1]?.path === 'api/custom-tool-studio/catalog' && requests[1].opts.method === 'GET' && requests[1].opts.signal === signal)
await mountedApi?.saveVisibility('mcp', 'opaque:server/tool', { alwaysVisible: true })
check('visibility uses relative POST and preserves opaque identity', requests[2]?.path === 'api/custom-tool-studio/visibility'
  && requests[2].opts.method === 'POST' && requests[2].opts.body === '{"page":"mcp","id":"opaque:server/tool","alwaysVisible":true}')
check('mounted studio no longer exposes MCP calls', mountedApi !== undefined && !Object.getOwnPropertyNames(Object.getPrototypeOf(mountedApi)).some((name) => /^mcp/i.test(name)))
for (const cleanup of cleanups.reverse()) cleanup()
check('plugin disposal removes its Client registrations', registrations.length === 0)

// --- grouping --------------------------------------------------------------
const toolA = { id: 't_a', name: 'tool_a', description: 'A', enabled: true, dangerous: false }
const toolB = { id: 't_b', name: 'tool_b', description: 'B', enabled: false, dangerous: false }
const toolC = { id: 't_c', name: 'tool_c', description: 'C', enabled: true, dangerous: false }
const packOne = { id: 'p_1', name: '文本包', description: '处理文本', alwaysUnlocked: true }
const packTwo = { id: 'p_2', name: '空包', description: '' }
const grouped = groupTools(
  [{ ...toolA, packId: 'p_1' }, { ...toolB, packId: 'p_1' }, { ...toolC, packId: '' }],
  [packOne, packTwo],
)
check('groupTools one group per pack plus ungrouped', grouped.length === 3, String(grouped.length))
check('groupTools pack order follows the pack list', grouped[0].pack?.id === 'p_1' && grouped[1].pack?.id === 'p_2')
check('groupTools membership by packId', grouped[0].tools.length === 2 && grouped[0].tools[1].name === 'tool_b')
check('groupTools empty pack stays', grouped[1].tools.length === 0)
check('groupTools ungrouped last', grouped[2].pack === null && grouped[2].tools.length === 1 && grouped[2].tools[0].name === 'tool_c')

const noUngrouped = groupTools([{ ...toolA, packId: 'p_1' }], [packOne])
check('groupTools omits an empty ungrouped group', noUngrouped.length === 1 && noUngrouped[0].pack?.id === 'p_1')

const orphaned = groupTools([{ ...toolA, packId: 'p_gone' }], [])
check('groupTools still lists a tool whose pack vanished', orphaned.length === 1 && orphaned[0].pack === null && orphaned[0].tools.length === 1)

// --- grouped list rendering ------------------------------------------------
const noop = () => {}
const listProps = {
  t,
  groups: grouped,
  allowUngroupedUnlock: true,
  isPending: () => false,
  isPendingPack: () => false,
  onTogglePack: noop,
  onEditPack: noop,
  onDeletePack: noop,
  onTest: noop,
  onEdit: noop,
  onDelete: noop,
  onToggle: noop,
}
let listTree
try {
  listTree = render(ToolList(listProps))
  check('ToolList renders without throwing', true)
} catch (error) {
  check('ToolList renders without throwing', false, error.message)
}
const cards = collect(listTree, (node) => cls(node).split(' ').includes('cts-card'))
check('one card per group', cards.length === 3, String(cards.length))
check('pack cards carry data-pack-id', cards[0].props['data-pack-id'] === 'p_1' && cards[2].props['data-pack-id'] === 'ungrouped')
const packNames = collect(listTree, (node) => cls(node) === 'cts-packName').map(textOf)
check('pack names rendered', packNames.join('|') === '文本包|空包|pack.ungrouped', packNames.join('|'))
const packDescs = collect(listTree, (node) => cls(node) === 'cts-packDesc').map(textOf)
check('pack description rendered, empty one omitted', packDescs.length === 1 && packDescs[0] === '处理文本', packDescs.join('|'))
const countBadges = collect(listTree, (node) => cls(node) === 'cts-badge' && textOf(node) === 'list.count')
check('custom packs use the same count badge as external groups', countBadges.length === 3, String(countBadges.length))

const alwaysUnlockedBadges = collect(listTree, (node) => cls(node) === 'cts-badge' && textOf(node) === 'pack.alwaysUnlocked')
check('always-unlocked pack gets a badge', alwaysUnlockedBadges.length === 1, String(alwaysUnlockedBadges.length))
const ungroupedUnlockBadges = collect(listTree, (node) => cls(node) === 'cts-badge' && textOf(node) === 'pack.ungroupedUnlockable')
check('ungrouped card shows the single-tool badge when enabled', ungroupedUnlockBadges.length === 1, String(ungroupedUnlockBadges.length))

const packSwitches = collect(listTree, (node) => node?.props?.role === 'switch' && node.props['aria-label'] === 'pack.toggle')
const rowSwitches = collect(listTree, (node) => node?.props?.role === 'switch' && node.props['aria-label'] === 'row.toggle')
check('pack groups have a switch, ungrouped does not', packSwitches.length === 2, String(packSwitches.length))
check('every tool row keeps its own switch', rowSwitches.length === 3, String(rowSwitches.length))
check('partially-enabled pack renders off', packSwitches[0].props['aria-checked'] === 'false', packSwitches[0].props['aria-checked'])
const mixedBadge = collect(listTree, (node) => cls(node) === 'cts-badge cts-badgeMixed')
check('mixed state gets an enabled count badge', mixedBadge.length === 1 && textOf(mixedBadge[0]) === 'pack.partial')
check('empty pack switch is disabled', packSwitches[1].props.disabled === true)

const packEditButtons = collect(listTree, (node) => node?.type === 'button' && textOf(node) === 'pack.edit')
const packDeleteButtons = collect(listTree, (node) => node?.type === 'button' && textOf(node) === 'pack.delete')
check('pack edit/delete buttons per pack', packEditButtons.length === 2 && packDeleteButtons.length === 2, `${packEditButtons.length}/${packDeleteButtons.length}`)
const emptyNote = collect(listTree, (node) => cls(node) === 'cts-packEmpty').map(textOf)
check('empty pack shows the hint', emptyNote.includes('pack.empty'), emptyNote.join('|'))
const [ungroupedHeader] = collect(cards[2], (node) => cls(node).split(' ').includes('cts-listHead'))
check('ungrouped header has no switch', ungroupedHeader && !collect(ungroupedHeader, (node) => node.props?.role === 'switch').length)

// --- pack editor -----------------------------------------------------------
const packEditorTree = render(PackEditorDialog({
  t,
  api: { createPack: async () => ({ pack: {} }), updatePack: async () => ({ pack: {} }) },
  mode: 'edit',
  pack: { ...packOne, id: 'p_1' },
  tools: [{ ...toolA, packId: 'p_1' }, { ...toolB, packId: 'p_1' }, { ...toolC, packId: '' }],
  onClose: noop,
  onSaved: noop,
}))
const packEditorInputs = collect(packEditorTree, (node) => node?.type === 'input' && node.props.type === undefined)
check('pack editor has name + description inputs', packEditorInputs.length === 2, String(packEditorInputs.length))
check('pack editor seeds the name', packEditorInputs[0].props.value === '文本包')
check('pack editor seeds the description', packEditorInputs[1].props.value === '处理文本')
const checkboxes = collect(packEditorTree, (node) => node?.type === 'input' && node.props.type === 'checkbox')
check('one checkbox per tool', checkboxes.length === 3, String(checkboxes.length))
check('members preselected from packId', JSON.stringify(checkboxes.map((node) => node.props.checked)) === JSON.stringify([true, true, false]), checkboxes.map((node) => node.props.checked).join(','))
const packEditorSwitches = collect(packEditorTree, (node) => node?.props?.role === 'switch')
check(
  'pack editor exposes one always-unlocked switch, seeded from the pack',
  packEditorSwitches.length === 1
    && packEditorSwitches[0].props['aria-label'] === 'packEditor.alwaysUnlocked'
    && packEditorSwitches[0].props['aria-checked'] === 'true',
  `${packEditorSwitches.length}/${packEditorSwitches[0]?.props?.['aria-checked']}`,
)
const packEditorFooter = collect(packEditorTree, (node) => node?.type === 'button' && (cls(node).includes('cts-primary') || cls(node).includes('cts-ghost')))
check('pack editor footer cancel + save', packEditorFooter.length === 2 && textOf(packEditorFooter[1]) === 'packEditor.saveEdit', packEditorFooter.map(textOf).join('|'))

const emptyPackEditor = render(PackEditorDialog({
  t,
  api: { createPack: async () => ({ pack: {} }), updatePack: async () => ({ pack: {} }) },
  mode: 'create',
  pack: null,
  tools: [],
  onClose: noop,
  onSaved: noop,
}))
check('create mode has no preselected member', collect(emptyPackEditor, (node) => node?.props?.type === 'checkbox').length === 0)
check('empty tool list shows its hint', collect(emptyPackEditor, (node) => cls(node) === 'cts-checkEmpty').length === 1)
check('create mode save label', textOf(collect(emptyPackEditor, (node) => node?.type === 'button' && cls(node).includes('cts-primary'))[0]) === 'packEditor.saveCreate')

// --- delete pack -----------------------------------------------------------
const deletePackTree = render(DeletePackDialog({
  t,
  api: { removePack: async () => ({ deleted: true, pack: {}, tools: [] }) },
  pack: { id: 'p_1', name: '文本包' },
  memberCount: 2,
  onClose: noop,
  onDeleted: noop,
}))
check('delete pack dialog title', textOf(collect(deletePackTree, (node) => cls(node) === 'cts-dialogTitle')[0]) === 'deletePack.title')
check('delete pack names the pack', textOf(collect(deletePackTree, (node) => cls(node) === 'cts-confirmTitle')[0]) === 'deletePack.target')
const deletePackButtons = collect(deletePackTree, (node) => node?.type === 'button')
check('delete pack confirm button', deletePackButtons.some((node) => textOf(node) === 'deletePack.confirm'))

// --- tool editor pack select ----------------------------------------------
const editorTree = render(EditorDialog({
  t,
  api: { create: async () => ({}), update: async () => ({}) },
  mode: 'edit',
  record: { ...toolA, packId: 'p_1', parameters: { type: 'object', properties: {} }, code: 'def run(a):\n    return 1\n' },
  packs: [packOne, packTwo],
  onClose: noop,
  onSaved: noop,
}))
const selects = collect(editorTree, (node) => node?.type === 'select')
check('tool editor has a pack select', selects.length === 1, String(selects.length))
check('pack select preselects the record pack', selects[0].props.value === 'p_1', String(selects[0].props.value))
const options = collect(selects[0], (node) => node?.type === 'option')
check('pack select lists "no pack" plus every pack', options.length === 3, String(options.length))
check('first option is "no pack"', textOf(options[0]) === 'editor.packNone')
check('pack options carry ids', options[1].props.value === 'p_1' && options[2].props.value === 'p_2')

const unused = render(EditorDialog({
  t,
  api: { create: async () => ({}), update: async () => ({}) },
  mode: 'create',
  record: null,
  packs: [{ id: 'p_9', name: '别的包' }],
  onClose: noop,
  onSaved: noop,
}))
const unusedSelect = collect(unused, (node) => node?.type === 'select')[0]
check('new tool defaults to no pack', unusedSelect.props.value === '', String(unusedSelect.props.value))
check('new tool still lists the packs', collect(unusedSelect, (node) => node?.type === 'option').length === 2)

// Only the root needs persistent hooks. Use manually resolved promises to
// exercise stale reads deterministically.
function mountStudio(api) {
  const cells = []
  const matching = (a, b) => a?.length === b.length && b.every((value, index) => Object.is(a[index], value))
  return () => {
    const effects = []
    const old = { ...ReactStub }
    let index = 0
    Object.assign(ReactStub, {
      useState(initial) {
        const i = index++
        if (!(i in cells)) cells[i] = typeof initial === 'function' ? initial() : initial
        return [cells[i], (next) => { cells[i] = typeof next === 'function' ? next(cells[i]) : next }]
      },
      useRef(initial) { const i = index++; return cells[i] ?? (cells[i] = { current: initial }) },
      useCallback(fn, deps) {
        const i = index++
        if (!matching(cells[i]?.deps, deps)) cells[i] = { fn, deps }
        return cells[i].fn
      },
      useEffect(fn, deps) {
        const i = index++
        if (!matching(cells[i]?.deps, deps)) effects.push(() => {
          cells[i]?.cleanup?.()
          cells[i] = { deps, cleanup: fn() }
        })
      },
    })
    let root
    try { root = StudioPage({ locale, api }) } finally { Object.assign(ReactStub, old) }
    for (const effect of effects) effect()
    return render(root)
  }
}

const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const flush = () => new Promise((resolve) => setImmediate(resolve))
const grant = (name, id, enabled = true, alwaysVisible = false) => ({ name, visibility: { id, enabled, alwaysVisible } })
const pluginTool = grant('plugin_tool', 'opaque/plugin')
const supported = { ...catalog,
  builtin: [grant('run_code', 'protected'), grant('grep', 'opaque/builtin')],
  plugins: [{ id: 'studio', tools: [grant('custom_tool_manage', 'baseline'), pluginTool, { name: 'legacy' }] }],
  unknown: [grant('not_attributed', 'unknown')],
  mcp: [{ id: 'server', tools: [grant('mcp_tool', 'opaque/mcp', false, true)] }],
}
const originalTool = { ...toolA, packId: packOne.id }
const originalList = { tools: [originalTool], packs: [packOne] }
let currentList = originalList, currentCatalog = supported, nextCatalog, nextList, catalogReads = 0, listReads = 0
const calls = { settings: [], row: [], native: [] }
const queue = (kind, args) => {
  const request = deferred()
  calls[kind].push({ args, ...request })
  return request.promise
}
const draw = mountStudio({
  list: () => { listReads++; const next = nextList; nextList = undefined; return next?.promise ?? Promise.resolve(currentList) },
  catalog: () => { catalogReads++; const next = nextCatalog; nextCatalog = undefined; return next?.promise ?? Promise.resolve(currentCatalog) },
  saveSettings: (...args) => queue('settings', args),
  saveVisibility: (...args) => queue('row', args),
  setEnabled: (...args) => queue('native', args),
})
const pages = (tree) => collect(tree, (node) => node.props?.role === 'tabpanel')
const panel = (tree, page) => pages(tree).find((node) => node.props.id.endsWith(`-${page}`))
const pin = (node) => collect(node, (el) => el.type === 'input' && el.props.type === 'checkbox')[0]
const flag = (node) => pin(collect(node, (el) => cls(el) === 'cts-visibilityPage')[0])
const row = (tree, page, name) => collect(panel(tree, page), (node) => node.type === 'li')
  .find((node) => collect(node, (el) => cls(el) === 'cts-rowName').map(textOf).includes(name))
const toggle = (node) => collect(node, (el) => el.props?.role === 'switch')[0]
const click = (tree, label) => collect(tree, (node) => node.type === 'button' && textOf(node) === label)[0].props.onClick()
const change = (node, checked) => node.props.onChange({ currentTarget: { checked } })
let screen = draw()
check('page preferences wait for initial settings', pages(screen).every((node) => flag(node).props.disabled))
await flush()
screen = draw()
check('four page checkboxes default to off / on / on / on', pages(screen).map((node) => flag(node).props.checked).join() === 'false,true,true,true')

const oldCustomRow = row(screen, 'custom', 'tool_a')
check('legacy custom pin defaults off but inherits always-unlocked pack', !pin(oldCustomRow).props.checked && textOf(oldCustomRow).includes('visibility.inheritedPack'))
const staleList = nextList = deferred()
click(screen, 'page.refresh')
change(pin(oldCustomRow), true)
toggle(oldCustomRow).props.onClick()
let customRow = row(draw(), 'custom', 'tool_a')
check('custom pin uses the record id and locks native enable on the same row', JSON.stringify(calls.row[0]?.args) === '["custom","t_a",{"alwaysVisible":true}]'
  && calls.native.length === 0 && pin(customRow).props.disabled && toggle(customRow).props.disabled)
currentList = { ...originalList, tools: [{ ...originalTool, alwaysVisible: true }] }
calls.row[0].resolve({ tool: currentList.tools[0] })
await flush()
staleList.resolve(originalList)
await flush()
customRow = row(draw(), 'custom', 'tool_a')
check('stale list GET cannot undo a saved custom pin', listReads === 3 && pin(customRow).props.checked && !pin(customRow).props.disabled)
toggle(customRow).props.onClick()
check('custom enable still uses its native operation', JSON.stringify(calls.native[0]?.args) === '["t_a",false]')
calls.native[0].resolve({ tool: { ...currentList.tools[0], enabled: false } })
await flush()

screen = draw()
change(flag(panel(screen, 'custom')), true)
change(flag(panel(screen, 'plugins')), false)
check('page lock submits only the selected property', calls.settings.length === 1
  && JSON.stringify(calls.settings[0].args) === '[{"forceVisiblePages":{"custom":true}}]'
  && pages(draw()).every((node) => flag(node).props.disabled))
calls.settings[0].resolve({ settings: { forceVisiblePages: { custom: true, plugins: false } } })
await flush()
screen = draw()
check('a page save applies only the requested property, not unrelated settings', pages(screen).map((node) => flag(node).props.checked).join() === 'true,true,true,true')

click(screen, 'catalog.plugins')
draw()
await flush()
screen = draw()
check('external tabs also expose global settings but not custom creation buttons', collect(
  collect(screen, (node) => cls(node) === 'cts-headerActions')[0], (node) => node.type === 'button',
).map(textOf).join('|') === 'settings.button|page.refresh')
check('granted plugin, built-in and MCP rows have switches; protected, legacy and unknown rows do not',
  [['plugins', 'plugin_tool'], ['builtin', 'grep'], ['mcp', 'mcp_tool']].every(([page, name]) => pin(row(screen, page, name)) && toggle(row(screen, page, name)))
  && [['builtin', 'run_code'], ['plugins', 'custom_tool_manage'], ['plugins', 'legacy'], ['plugins', 'not_attributed']]
    .every(([page, name]) => row(screen, page, name) && !pin(row(screen, page, name)) && !toggle(row(screen, page, name))))
check('all four tabs share switch placement and pin styling',
  [['custom', 'tool_a'], ['plugins', 'plugin_tool'], ['builtin', 'grep'], ['mcp', 'mcp_tool']].every(([page, name]) => {
    const [controls] = collect(row(screen, page, name), (node) => cls(node) === 'cts-rowControls')
    return controls && toggle(controls)?.props['aria-label'] === 'row.toggle' && pin(controls)?.props['aria-label'] === 'visibility.rowLabel'
  }))
const mcpRow = row(screen, 'mcp', 'mcp_tool')
check('disabled MCP row can be pinned but remains disabled', pin(mcpRow).props.checked && toggle(mcpRow).props['aria-checked'] === 'false'
  && textOf(mcpRow).includes('row.badge.disabled'))

const staleCatalog = nextCatalog = deferred()
click(screen, 'page.refresh')
screen = draw()
const oldPluginRow = row(screen, 'plugins', 'plugin_tool')
toggle(oldPluginRow).props.onClick()
change(pin(oldPluginRow), true)
let pluginRow = row(draw(), 'plugins', 'plugin_tool')
check('both external row controls lock and use the opaque identity', calls.row.length === 2
  && JSON.stringify(calls.row[1].args) === '["plugins","opaque/plugin",{"enabled":false}]'
  && pin(pluginRow).props.disabled && toggle(pluginRow).props.disabled)
const disabledTool = grant('plugin_tool', 'opaque/plugin', false)
currentCatalog = { ...supported, plugins: [{ id: 'studio', tools: [disabledTool] }] }
calls.row[1].resolve(disabledTool)
await flush()
staleCatalog.resolve(supported)
await flush()
screen = draw()
pluginRow = row(screen, 'plugins', 'plugin_tool')
check('stale catalog GET does not undo an accepted external switch', catalogReads === 3 && toggle(pluginRow).props['aria-checked'] === 'false')
change(pin(pluginRow), true)
calls.row[2].reject('host rejected the row change')
change(flag(panel(screen, 'plugins')), false)
calls.settings[1].reject('host rejected the page change')
await flush()
screen = draw()
pluginRow = row(screen, 'plugins', 'plugin_tool')
check('backend errors appear by the relevant controls without changing checked state', !pin(pluginRow).props.checked && !pin(pluginRow).props.disabled
  && collect(pluginRow, (node) => node.props?.role === 'alert').length === 1
  && flag(panel(screen, 'plugins')).props.checked && collect(panel(screen, 'plugins'), (node) => node.props?.role === 'alert').length === 2)

console.log(fails.length === 0 ? '\nALL PASS' : `\nFAILED: ${fails.join(', ')}`)
process.exit(fails.length === 0 ? 0 : 1)
