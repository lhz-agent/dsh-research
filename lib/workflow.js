export const RESEARCH_TOOLS = new Set(['web_search', 'web_fetch'])

export function sourceUrl(value) {
  try {
    const url = new URL(value)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return null
    url.hash = ''
    return url
  } catch { return null }
}

export function siteFor(value, sites) {
  const host = sourceUrl(value)?.hostname.toLowerCase().replace(/\.$/, '')
  return sites.filter(site => host === site.domain || host?.endsWith('.' + site.domain))
    .sort((a, b) => b.domain.length - a.domain.length)[0]
}

export function resultSources(name, result, sites) {
  if (result?.isError !== false) return []
  const value = result.value
  // Use the structured result, never URLs quoted inside webpage text.
  const urls = name === 'web_search' && Array.isArray(value?.sources)
    ? value.sources.map(item => item?.url)
    : name === 'web_fetch' && value?.statusCode >= 200 && value.statusCode < 300
      ? [value.url] : []
  return [...new Set(urls.map(url => sourceUrl(url)?.href).filter(url => url && siteFor(url, sites)))].slice(0, 30)
}

export function newState() {
  return { draft: '', revision: 0, checkedAt: null, sources: new Set(), decision: '', blocks: 0 }
}

export function stage(state, now, windowMs) {
  if (!state.draft) return 'draft'
  if (state.checkedAt === null || now < state.checkedAt || now - state.checkedAt >= windowMs) return 'research'
  return state.decision ? 'implement' : 'compare'
}

export function updateDraft(state, draft) {
  state.draft = draft
  state.revision += 1
  state.checkedAt = null
  state.sources.clear()
  state.decision = ''
  // Do not replenish the block budget without a successful lookup.
}
