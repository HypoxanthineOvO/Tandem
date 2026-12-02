/** Derived collaboration topology. No viewer permissions or log bodies are persisted here. */
import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type { CollabNode } from './collab-snapshot.ts'
import { object } from './util.ts'

export interface IndexedNode {
  node: CollabNode
  identity: number
  sourceStamp?: string
  pending: number
  questions?: string
}
export interface IndexedRecord extends IndexedNode { revision: number; process: string; activeDescendants: number }
export interface IndexedPage { revision: number; count: number; complete: boolean; process: string }
interface RootRow { epoch: string; commit: number; first: number; badge: number; question: number; at: number }
export interface TreeCommit { rootId: string; parents: readonly string[]; nodes: readonly string[]; first: boolean; badge: boolean; questions: boolean }
interface PageWrite { parentId: string; expected: ReadonlySet<string>; complete: boolean }
const activeState = (node: CollabNode) => ['running', 'queued', 'asking-parent', 'waiting-user'].includes(node.state)
const waitingState = (node: CollabNode) => node.state === 'idle' || node.state === 'unknown'
const schema = `
  CREATE TABLE IF NOT EXISTS root(id TEXT PRIMARY KEY, epoch TEXT NOT NULL, tx INTEGER NOT NULL, first_rev INTEGER NOT NULL,
    badge_rev INTEGER NOT NULL, question_rev INTEGER NOT NULL, at INTEGER NOT NULL,
    total INTEGER NOT NULL DEFAULT 0, pending INTEGER NOT NULL DEFAULT 0,
    unresolved INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS node(root TEXT NOT NULL, id TEXT NOT NULL, parent TEXT, created INTEGER NOT NULL,
    rev INTEGER NOT NULL, process TEXT NOT NULL, payload TEXT NOT NULL, stamp TEXT, pending INTEGER NOT NULL,
    running INTEGER NOT NULL, questions TEXT, PRIMARY KEY(root,id));
  CREATE INDEX IF NOT EXISTS node_parent ON node(root,parent,id);
  CREATE INDEX IF NOT EXISTS node_id ON node(id);
  CREATE TABLE IF NOT EXISTS active(root TEXT NOT NULL, id TEXT NOT NULL, process TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(root,id,process));
  CREATE TABLE IF NOT EXISTS running(root TEXT NOT NULL, process TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY(root,process));
  CREATE TRIGGER IF NOT EXISTS count_running_insert AFTER INSERT ON node WHEN NEW.running BEGIN
    INSERT INTO running VALUES(NEW.root,NEW.process,1) ON CONFLICT(root,process) DO UPDATE SET n=n+1;
  END;
  CREATE TRIGGER IF NOT EXISTS count_running_update AFTER UPDATE ON node BEGIN
    UPDATE running SET n=n-OLD.running WHERE root=OLD.root AND process=OLD.process AND OLD.running;
    INSERT INTO running SELECT NEW.root,NEW.process,1 WHERE NEW.running ON CONFLICT(root,process) DO UPDATE SET n=n+1;
  END;
  CREATE TRIGGER IF NOT EXISTS count_running_delete AFTER DELETE ON node WHEN OLD.running BEGIN
    UPDATE running SET n=n-1 WHERE root=OLD.root AND process=OLD.process;
  END;
  CREATE TABLE IF NOT EXISTS page(root TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, count INTEGER NOT NULL,
    complete INTEGER NOT NULL, process TEXT NOT NULL, PRIMARY KEY(root,id));
  CREATE TRIGGER IF NOT EXISTS add_node AFTER INSERT ON node BEGIN
    UPDATE root SET total=total+(NEW.parent IS NOT NULL), pending=pending+NEW.pending,
      unresolved=unresolved+(NEW.parent IS NOT NULL) WHERE id=NEW.root;
  END;
  CREATE TRIGGER IF NOT EXISTS update_node AFTER UPDATE ON node BEGIN
    UPDATE root SET pending=pending+NEW.pending-OLD.pending WHERE id=NEW.root;
  END;
  CREATE TRIGGER IF NOT EXISTS drop_node AFTER DELETE ON node BEGIN
    UPDATE root SET total=total-(OLD.parent IS NOT NULL), pending=pending-OLD.pending,
      unresolved=unresolved-(OLD.parent IS NOT NULL) WHERE id=OLD.root;
  END;
  CREATE TRIGGER IF NOT EXISTS add_page AFTER INSERT ON page WHEN NEW.complete AND NEW.id <> NEW.root BEGIN
    UPDATE root SET unresolved=unresolved-1 WHERE id=NEW.root;
  END;
  CREATE TRIGGER IF NOT EXISTS update_page AFTER UPDATE ON page WHEN NEW.id <> NEW.root BEGIN
    UPDATE root SET unresolved=unresolved-NEW.complete+OLD.complete WHERE id=NEW.root;
  END;
  CREATE TRIGGER IF NOT EXISTS drop_page AFTER DELETE ON page WHEN OLD.complete AND OLD.id <> OLD.root BEGIN
    UPDATE root SET unresolved=unresolved+1 WHERE id=OLD.root;
  END;
  PRAGMA user_version=1;
`

/** Root/parent-indexed SQLite WAL with per-resource versions and incremental root counts. */
export class TreeIndex {
  private db?: DatabaseSync
  private readonly process = randomUUID()
  private readonly statements = new Map<string, ReturnType<DatabaseSync['prepare']>>()
  constructor(private readonly dir: string, private readonly warn: (code: string) => void) {}

  private database(): DatabaseSync {
    if (this.db) return this.db
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const path = join(this.dir, 'collab-snapshot-v1.sqlite')
    const open = () => {
      const db = new DatabaseSync(path)
      try {
        db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;')
        const version = db.prepare('PRAGMA user_version').get()?.user_version
        if (version !== 0 && version !== 1) throw new Error('Unrecognized collaboration index version')
        db.exec(schema)
        db.prepare('DELETE FROM active WHERE process<>?').run(this.process)
        db.prepare('DELETE FROM running WHERE process<>?').run(this.process)
        return db
      } catch (error) { db.close(); throw error }
    }
    try { return this.db = open() }
    catch (error) {
      const code = object(error).errcode
      if (typeof code !== 'number' || ![11, 26].includes(code & 255)) throw error
      const suffix = `.unreadable-${randomUUID()}`
      for (const file of [path, `${path}-wal`, `${path}-shm`]) {
        try { renameSync(file, `${file}${suffix}`) }
        catch (renameError) { if (object(renameError).code !== 'ENOENT') throw renameError }
      }
      this.warn('collab-index-rebuilt')
      return this.db = open()
    }
  }

  private stmt(sql: string) {
    let statement = this.statements.get(sql)
    if (!statement) { statement = this.database().prepare(sql); this.statements.set(sql, statement) }
    return statement
  }
  private row(sql: string, ...args: SQLInputValue[]) { return this.stmt(sql).get(...args) }
  close() { this.statements.clear(); this.db?.close(); this.db = undefined }

  root(id: string): RootRow | undefined {
    const row = this.row('SELECT epoch,tx,first_rev,badge_rev,question_rev,at FROM root WHERE id=?', id)
    if (row) return { epoch: String(row.epoch), commit: Number(row.tx), first: Number(row.first_rev), badge: Number(row.badge_rev), question: Number(row.question_rev), at: Number(row.at) }
  }
  counts(root: string) {
    const row = this.row('SELECT total,pending,unresolved,COALESCE((SELECT n FROM running WHERE root=? AND process=?),0) AS running FROM root WHERE id=?', root, this.process, root)
    return { total: Number(row?.total ?? 0), running: Number(row?.running ?? 0), pendingDecisions: Number(row?.pending ?? 0), unresolved: Number(row?.unresolved ?? 0) }
  }
  /** @param root - tree root. @returns descendants whose last indexed state is `error`; read on badge reads only. */
  failed(root: string): number {
    return Number(this.row("SELECT count(*) AS n FROM node WHERE root=? AND parent IS NOT NULL AND json_extract(payload,'$.state')='error'", root)?.n ?? 0)
  }
  private decode(row: Record<string, string | number | bigint | Uint8Array | null>): IndexedRecord {
    const value: unknown = JSON.parse(String(row.payload))
    const node = object(value)
    if (node.id !== row.id || (node.parentId ?? null) !== row.parent || typeof node.label !== 'string' || typeof node.state !== 'string' || !node.backend) throw new Error('Invalid collaboration node row')
    return { node: node as object as CollabNode, revision: Number(row.rev), identity: Number(row.created), process: String(row.process), pending: Number(row.pending), activeDescendants: Number(row.active_n ?? 0), sourceStamp: typeof row.stamp === 'string' ? row.stamp : undefined, questions: typeof row.questions === 'string' ? row.questions : undefined }
  }
  node(root: string, id: string) {
    const row = this.row('SELECT node.*,active.n AS active_n FROM node LEFT JOIN active ON active.root=node.root AND active.id=node.id AND active.process=? WHERE node.root=? AND node.id=?', this.process, root, id)
    return row && this.decode(row)
  }
  rootsOf(id: string) { return this.stmt('SELECT root FROM node WHERE id=?').all(id).map(row => String(row.root)) }
  children(root: string, parent: string, after: string, limit: number) {
    return this.stmt('SELECT node.*,active.n AS active_n FROM node LEFT JOIN active ON active.root=node.root AND active.id=node.id AND active.process=? WHERE node.root=? AND node.parent=? AND node.id>? ORDER BY node.id LIMIT ?').all(this.process, root, parent, after, limit).map(row => this.decode(row))
  }
  page(root: string, id: string): IndexedPage | undefined {
    const row = this.row('SELECT * FROM page WHERE root=? AND id=?', root, id)
    if (row) return { revision: Number(row.rev), count: Number(row.count), complete: row.complete === 1, process: String(row.process) }
  }
  questionOwners(root: string) { return this.stmt('SELECT id FROM node WHERE root=? AND pending>0').all(root).map(row => String(row.id)) }
  fresh(process: string) { return process === this.process }

  /** Atomically replace the affected rows; unchanged resources retain their revision. */
  write(rootId: string, records: readonly IndexedNode[], now: number, page?: PageWrite, detailOnly?: string, remove?: string, leafIds?: ReadonlySet<string>): TreeCommit | undefined {
    const db = this.database(), previous = this.root(rootId)
    if (!previous && !records.some(record => record.node.id === rootId)) return
    const replaced = records.find(record => record.node.id === rootId)
    const reset = previous && replaced && this.node(rootId, rootId)?.identity !== replaced.identity
    const before = this.counts(rootId), tx = reset ? 1 : (previous?.commit ?? 0) + 1
    let first = !previous || !!reset, question = false, badge = first
    const nodes = new Set<string>(), parents = new Set<string>(), pageCounts = new Set<string>()
    const changeAncestors = (parent: string | undefined, step: number) => {
      if (!step) return
      const seen = new Set<string>()
      while (parent && !seen.has(parent)) {
        seen.add(parent)
        const owner = this.node(rootId, parent)
        if (!owner) break
        const before = owner.activeDescendants
        this.stmt('INSERT INTO active VALUES(?,?,?,?) ON CONFLICT(root,id,process) DO UPDATE SET n=n+excluded.n').run(rootId, parent, this.process, step)
        if (waitingState(owner.node) && (before > 0) !== (before + step > 0)) {
          nodes.add(parent)
          this.stmt('UPDATE node SET rev=? WHERE root=? AND id=?').run(tx, rootId, parent)
          if (owner.node.parentId) parents.add(owner.node.parentId)
          if (parent === rootId || owner.node.parentId === rootId) first = true
        }
        parent = owner.node.parentId
      }
    }
    const drop = (id: string) => {
      const existing = this.node(rootId, id)
      if (!existing?.node.parentId) return
      changeAncestors(existing.node.parentId, -(existing.activeDescendants + Number(this.fresh(existing.process) && activeState(existing.node))))
      const descendants = `WITH RECURSIVE subtree(id) AS (VALUES (?) UNION SELECT node.id FROM node JOIN subtree ON node.parent=subtree.id WHERE node.root=?)`
      const removed = this.stmt(`${descendants} SELECT id FROM subtree`).all(id, rootId)
      for (const row of removed) {
        const removedId = String(row.id)
        nodes.add(removedId); parents.add(removedId)
        question ||= this.node(rootId, removedId)?.questions !== undefined
      }
      this.stmt(`${descendants} DELETE FROM active WHERE root=? AND id IN (SELECT id FROM subtree)`).run(id, rootId, rootId)
      this.stmt(`${descendants} DELETE FROM page WHERE root=? AND id IN (SELECT id FROM subtree)`).run(id, rootId, rootId)
      this.stmt(`${descendants} DELETE FROM node WHERE root=? AND id IN (SELECT id FROM subtree)`).run(id, rootId, rootId)
      parents.add(existing.node.parentId); pageCounts.add(existing.node.parentId)
      question ||= existing.questions !== undefined
      first ||= existing.node.parentId === rootId
    }
    db.exec('BEGIN IMMEDIATE')
    try {
      if (reset) {
        this.stmt('DELETE FROM page WHERE root=?').run(rootId)
        this.stmt('DELETE FROM active WHERE root=?').run(rootId)
        this.stmt('DELETE FROM node WHERE root=?').run(rootId)
        this.stmt('DELETE FROM root WHERE id=?').run(rootId)
      }
      if (!previous || reset) this.stmt('INSERT INTO root(id,epoch,tx,first_rev,badge_rev,question_rev,at) VALUES(?,?,0,0,0,0,?)').run(rootId, randomUUID(), now)
      if (remove) drop(remove)
      for (const record of records) {
        const node = record.node, old = this.node(rootId, node.id), payload = JSON.stringify(node)
        const replacesNode = old && (old.identity !== record.identity || old.node.parentId !== node.parentId)
        if (replacesNode) drop(node.id)
        const changed = !old || old.identity !== record.identity || JSON.stringify(old.node) !== payload
        const fresh = old?.process === this.process
        const questionChanged = old?.questions !== record.questions || (old?.pending ?? 0) !== record.pending
        if (changed || !fresh || questionChanged || old.sourceStamp !== record.sourceStamp || detailOnly === node.id) {
          this.stmt(`INSERT INTO node(root,id,parent,created,rev,process,payload,stamp,pending,running,questions) VALUES(?,?,?,?,?,?,?,?,?,?,?)
            ON CONFLICT(root,id) DO UPDATE SET parent=excluded.parent,created=excluded.created,rev=excluded.rev,process=excluded.process,
            payload=excluded.payload,stamp=excluded.stamp,pending=excluded.pending,running=excluded.running,questions=excluded.questions`)
            .run(rootId, node.id, node.parentId ?? null, record.identity, tx, this.process, payload, record.sourceStamp ?? null,
              record.pending, node.parentId && node.state === 'running' ? 1 : 0, record.questions ?? null)
          nodes.add(node.id)
          changeAncestors(node.parentId, Number(activeState(node)) - Number(!!old && fresh && !replacesNode && activeState(old.node)))
        }
        if (questionChanged) question = true
        if (changed || !fresh) {
          if (node.parentId) { parents.add(node.parentId); if (!old) pageCounts.add(node.parentId) }
          if (!node.parentId || node.parentId === rootId) first = true
        }
      }
      if (page) {
        const old = this.page(rootId, page.parentId)
        if (page.complete) {
          for (const row of this.stmt('SELECT id FROM node WHERE root=? AND parent=?').all(rootId, page.parentId)) {
            const id = String(row.id)
            if (!page.expected.has(id)) drop(id)
          }
        }
        if (old?.complete !== page.complete || !old || !this.fresh(old.process)) { parents.add(page.parentId); pageCounts.add(page.parentId) }
      }
      for (const id of pageCounts) {
        const old = this.page(rootId, id), explicit = page?.parentId === id
        const count = Number(this.row('SELECT count(*) AS n FROM node WHERE root=? AND parent=?', rootId, id)?.n)
        const complete = explicit ? page.complete : (old?.complete ?? false) && old?.count === count
        if (old?.count !== count || old?.complete !== complete || explicit && old?.process !== this.process) {
          this.stmt(`INSERT INTO page(root,id,rev,count,complete,process) VALUES(?,?,?,?,?,?) ON CONFLICT(root,id) DO UPDATE
            SET rev=excluded.rev,count=excluded.count,complete=excluded.complete,process=excluded.process`)
            .run(rootId, id, tx, count, complete ? 1 : 0, explicit ? this.process : (old?.process ?? this.process))
          const parent = this.node(rootId, id)?.node.parentId
          if (parent) { parents.add(parent); if (parent === rootId) first = true }
        }
      }
      if (leafIds) {
        for (const leafId of leafIds) {
          if (leafId === rootId || leafId === page?.parentId || !this.node(rootId, leafId)) continue
          const count = Number(this.row('SELECT count(*) AS n FROM node WHERE root=? AND parent=?', rootId, leafId)?.n)
          if (count !== 0) continue
          const old = this.page(rootId, leafId)
          if (!old || !old.complete || old.count !== 0 || old.process !== this.process) {
            this.stmt(`INSERT INTO page(root,id,rev,count,complete,process) VALUES(?,?,?,0,1,?) ON CONFLICT(root,id) DO UPDATE
              SET rev=excluded.rev,count=0,complete=1,process=excluded.process`)
              .run(rootId, leafId, tx, this.process)
            const parent = this.node(rootId, leafId)?.node.parentId
            if (parent) { parents.add(parent); if (parent === rootId) first = true }
          }
        }
      }
      for (const id of parents) {
        const revisionChanged = this.stmt('UPDATE page SET rev=? WHERE root=? AND id=? AND rev<>? RETURNING id').get(tx, rootId, id, tx)
        if (revisionChanged && this.row('SELECT parent FROM node WHERE root=? AND id=?', rootId, id)?.parent === rootId) first = true
      }
      const after = this.counts(rootId)
      if (parents.has(rootId) || question || JSON.stringify(before) !== JSON.stringify(after)) first = true
      if (parents.has(rootId) && pageCounts.has(rootId) || JSON.stringify(before) !== JSON.stringify(after)) badge = true
      if (first || badge || question || nodes.size || parents.size) {
        this.stmt(`UPDATE root SET tx=?,first_rev=CASE WHEN ? THEN ? ELSE first_rev END,
          badge_rev=CASE WHEN ? THEN ? ELSE badge_rev END,question_rev=CASE WHEN ? THEN ? ELSE question_rev END,at=CASE WHEN ? THEN ? ELSE at END WHERE id=?`)
          .run(tx, +first, tx, +badge, tx, +question, tx, +first, now, rootId)
      }
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
    if (first || badge || question || parents.size || nodes.size) return { rootId, parents: [...parents], nodes: [...nodes], first, badge, questions: question }
  }
}
