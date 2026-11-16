export interface PickerModel { id: string; name: string; reasoning?: { efforts?: { id: string; name?: string }[]; defaultEffort?: string } }
export interface PickerGroup { id: string; name: string; models: readonly PickerModel[] }
export interface PickerSelection { provider: string; model: string; reasoningEffort?: string }
export const pickerRouteId = (provider: string, model: string): string => JSON.stringify([provider, model])
export function filterPickerGroups(groups: readonly PickerGroup[], provider: string, query: string) {
  const needle = query.trim().toLowerCase()
  return groups.flatMap(group => group.models.filter(model => (!provider || group.id === provider) && (!needle || `${group.name} ${group.id} ${model.name} ${model.id}`.toLowerCase().includes(needle))).map(model => ({ group, model, key: pickerRouteId(group.id, model.id) })))
}
export function filterPickerFavorites<T extends { key: string }>(rows: readonly T[], favorites: readonly string[]) {
  const selected = new Set(favorites)
  return rows.filter(row => selected.has(row.key))
}
export function pickerSelection(group: PickerGroup, model: PickerModel, current?: PickerSelection | null): PickerSelection {
  if (current?.provider === group.id && current.model === model.id) return current
  return { provider: group.id, model: model.id, ...(model.reasoning?.defaultEffort ? { reasoningEffort: model.reasoning.defaultEffort } : {}) }
}
/** Same model id appears once; each row retains its selectable provider routes. */
export function groupPickerModels(groups: readonly PickerGroup[], provider: string, query: string) {
  const rows = new Map<string, { key: string; model: PickerModel; sources: { group: PickerGroup; model: PickerModel; key: string }[] }>()
  for (const route of filterPickerGroups(groups, provider, query)) {
    let row = rows.get(route.model.id)
    if (!row) { row = { key: route.model.id, model: route.model, sources: [] }; rows.set(route.model.id, row) }
    row.sources.push(route)
  }
  return [...rows.values()]
}
