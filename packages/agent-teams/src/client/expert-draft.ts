/** Reapply only locally changed fields; remote edits to untouched fields survive. */
export function reapplyDraft(base: any, draft: any, latest: any): any {
  if (JSON.stringify(base) === JSON.stringify(draft)) return latest
  if (draft && base && latest && !Array.isArray(draft) && typeof draft === 'object' && typeof base === 'object' && typeof latest === 'object') {
    const next = { ...latest }
    for (const key of new Set([...Object.keys(base), ...Object.keys(draft)])) {
      if (!(key in draft)) { if (key in base) delete next[key] }
      else next[key] = reapplyDraft(base[key], draft[key], latest[key])
    }
    return next
  }
  return draft
}
export function rebaseExperts(base: any, draft: any, latest: any) {
  const key = (route: any) => JSON.stringify([route.provider, route.model])
  const removed = new Set(base.desiredPool.filter((route: any) => !draft.desiredPool.some((item: any) => key(item) === key(route))).map(key))
  const additions = draft.desiredPool.filter((route: any) => !base.desiredPool.some((item: any) => key(item) === key(route)))
  const desiredPool = latest.desiredPool.filter((route: any) => !removed.has(key(route)))
  for (const route of additions) if (!desiredPool.some((item: any) => key(item) === key(route))) desiredPool.push(route)
  return { ...latest, routing: reapplyDraft(base.routing, draft.routing, latest.routing), enabled: base.enabled === draft.enabled ? latest.enabled : draft.enabled, desiredPool }
}
