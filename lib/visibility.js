import { createHash } from 'node:crypto'

export const PAGE_DEFAULTS = Object.freeze({ custom: false, plugins: true, builtin: true, mcp: true })
export const EXTERNAL_PAGES = Object.freeze(['plugins', 'builtin', 'mcp'])

export const visibilityId = (page, provider, name) =>
  createHash('sha256').update(JSON.stringify([page, provider, name])).digest('hex')

export function mergePageVisibility(current, patch) {
  return Object.fromEntries(Object.entries(PAGE_DEFAULTS).map(([page, fallback]) => [page,
    typeof patch?.[page] === 'boolean' ? patch[page]
      : typeof current?.[page] === 'boolean' ? current[page] : fallback]))
}

export function externalVisibility(entry, rules) {
  const rule = rules?.[entry.id]
  return { id: entry.id, enabled: rule?.enabled !== false, alwaysVisible: rule?.alwaysVisible === true }
}

export function externalDeny(entries, rules, settings, unlocked = new Set()) {
  const denied = []
  for (const entry of entries) {
    const { enabled, alwaysVisible } = externalVisibility(entry, rules)
    if (!enabled || (settings.unlockMode === true && settings.forceVisiblePages?.[entry.page] === false
      && !alwaysVisible && !unlocked.has(entry.id))) denied.push(entry.name)
  }
  return denied
}
