/** Revision-bound wire patches; a missing baseline always requests a full snapshot. */
import type { CollabSnapshot, CollabNode } from './collab-snapshot.ts'
export interface CollabDelta extends Omit<CollabSnapshot, 'nodes'> {
  baseRevision: number
  nodes: Record<string, CollabNode>
  removed: string[]
}
/** Return only changed nodes; question and topology completeness metadata remain atomic. */
export function snapshotDelta(previous: CollabSnapshot, next: CollabSnapshot): CollabDelta {
  return { ...next, baseRevision: previous.revision, nodes: Object.fromEntries(Object.entries(next.nodes).filter(([id, node]) => JSON.stringify(node) !== JSON.stringify(previous.nodes[id]))), removed: Object.keys(previous.nodes).filter(id => !next.nodes[id]) }
}
/** Apply a patch only to its exact baseline; never merge across viewers or roots. */
export function applyDelta(previous: CollabSnapshot, delta: CollabDelta): CollabSnapshot {
  if (!previous || previous.revision !== delta.baseRevision || previous.rootId !== delta.rootId || previous.currentSessionId !== delta.currentSessionId) throw new Error('collaboration delta baseline unavailable')
  const { baseRevision: _base, removed, ...next } = delta
  const nodes = { ...previous.nodes, ...delta.nodes }
  for (const id of removed) delete nodes[id]
  return { ...next, nodes }
}
