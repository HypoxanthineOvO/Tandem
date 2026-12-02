/** Bounds the private source-health worker mailbox without making model receipts wait for SQLite. */
import type { ProviderIdMap } from './provider-ids.js';
import { Worker } from 'node:worker_threads';
import type { DispatchReceipt } from './dispatch-receipts.js';
import type { SourceHealthLedger } from './source-health.js';

export type SourceIdentity = { sourceId: string; canonicalModelId: string };
export type ReadMethod = 'read' | 'attempts';
export type ReadResult = ReturnType<SourceHealthLedger[ReadMethod]> | typeof UNAVAILABLE;
export type HealthCommand =
  | { type: 'observe'; receipt: DispatchReceipt; identity: SourceIdentity | undefined }
  | { type: 'dispose-session'; sessionId: string }
  | { type: 'loss'; receipts: number }
  | { type: 'read'; id: number; method: ReadMethod; payload: unknown; visible: string[]; aliases: ProviderIdMap }
  | { type: 'close' };
export type HealthReply = { type: 'consumed' | 'loss' | 'lost-receipts' | 'read-failed' }
  | { type: 'result'; id: number; value: ReadResult };
export const UNAVAILABLE = { ok: false, code: 'SOURCE_HEALTH_UNAVAILABLE' } as const;
const MUTATION_LIMIT = 4096, READ_LIMIT = 64, READ_TIMEOUT_MS = 15_000;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

/** The profile owns one worker until its admitted receipts have drained. */
export class SourceHealthWorkerClient {
  private readonly worker: Worker;
  private readonly ended = deferred<void>();
  private readonly reads = new Map<number, { resolve: (value: ReadResult) => void; timer: ReturnType<typeof setTimeout> }>();
  private accepting = true;
  private closing = false;
  private pending = 0;
  private lost = 0;
  private activeLoss = false;
  private lossPending = 0;
  private nextId = 0;

  constructor(path: string, private readonly report: (event: 'unavailable' | 'lost-receipts' | 'read-failed') => void) {
    // Source unit tests run with tsx; installed profiles load the built sibling entry.
    const filename = import.meta.url.endsWith('.ts') ? './source-health-worker.ts' : './source-health-worker.js';
    this.worker = new Worker(new URL(filename, import.meta.url), {
      workerData: { path, since: Date.now() }, name: 'vsp-source-health', env: {},
    });
    this.worker.on('message', (message: HealthReply) => {
      switch (message.type) {
        case 'consumed': this.pending--; this.sendLoss(); break;
        case 'loss': this.lossPending--; this.sendLoss(); break;
        case 'lost-receipts': case 'read-failed': this.report(message.type); break;
        case 'result': {
          const read = this.reads.get(message.id);
          if (!read) break;
          this.reads.delete(message.id);
          clearTimeout(read.timer);
          read.resolve(message.value);
          break;
        }
      }
    });
    this.worker.on('error', () => this.fail(true));
    this.worker.on('exit', code => { this.fail(code !== 0 || !this.closing); this.ended.resolve(); });
    this.worker.unref();
  }

  private fail(report: boolean): void {
    if (this.accepting && report) this.report('unavailable');
    this.accepting = false;
    for (const read of this.reads.values()) { clearTimeout(read.timer); read.resolve(UNAVAILABLE); }
    this.reads.clear();
  }

  private send(command: HealthCommand): void { this.worker.postMessage(command); }

  private sendLoss(force = false): void {
    if (!this.accepting || (!force && this.lossPending > 0) || !this.activeLoss) return;
    this.send({ type: 'loss', receipts: this.lost });
    this.lost = 0;
    this.activeLoss = false;
    this.lossPending++;
  }

  private mutate(command: Extract<HealthCommand, { type: 'observe' | 'dispose-session' }>): void {
    if (!this.accepting || this.closing) return;
    if (this.pending >= MUTATION_LIMIT) {
      if (command.type === 'observe') this.lost++;
      this.activeLoss = true;
      this.sendLoss();
      return;
    }
    this.pending++;
    this.send(command);
  }

  observe(receipt: DispatchReceipt, identity: SourceIdentity | undefined): void {
    this.mutate({ type: 'observe', receipt, identity });
  }

  disposeSession(sessionId: string): void { this.mutate({ type: 'dispose-session', sessionId }); }

  async read(method: ReadMethod, payload: unknown, visible: string[], aliases: ProviderIdMap = {}): Promise<ReadResult> {
    if (!this.accepting || this.closing || this.reads.size >= READ_LIMIT) return UNAVAILABLE;
    const id = ++this.nextId;
    this.sendLoss(true);
    const { promise, resolve } = deferred<ReadResult>();
    const timer = setTimeout(() => resolve(UNAVAILABLE), READ_TIMEOUT_MS);
    this.reads.set(id, { resolve, timer });
    try { this.send({ type: 'read', id, method, payload, visible, aliases }); }
    catch (error) {
      this.reads.delete(id); clearTimeout(timer);
      throw error;
    }
    return promise;
  }

  close(): Promise<void> {
    if (this.closing) return this.ended.promise;
    this.closing = true;
    if (this.accepting) {
      this.worker.ref();
      this.sendLoss(true);
      this.send({ type: 'close' });
    }
    return this.ended.promise;
  }
}
