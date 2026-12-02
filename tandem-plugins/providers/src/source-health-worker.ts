/** Owns all SQLite access for the profile's source-health projection. */
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { SourceHealthLedger } from './source-health.js';
import type { HealthCommand, HealthReply } from './source-health-worker-client.js';

const port = parentPort;
if (!port) throw new Error('Source-health worker requires a private parent port');
const { path, since } = workerData as { path: string; since: number };
await mkdir(dirname(path), { recursive: true, mode: 0o700 });
const reply = (message: HealthReply) => port.postMessage(message);
const ledger = new SourceHealthLedger(path, Date.now, () => reply({ type: 'lost-receipts' }), since);
port.on('message', (command: HealthCommand) => {
  switch (command.type) {
    case 'observe':
      ledger.observe(command.receipt, () => command.identity);
      reply({ type: 'consumed' });
      break;
    case 'dispose-session':
      ledger.disposeSession(command.sessionId);
      reply({ type: 'consumed' });
      break;
    case 'loss':
      ledger.markIngressLoss(command.receipts);
      reply({ type: 'loss' });
      break;
    case 'read': {
      let value: ReturnType<SourceHealthLedger[typeof command.method]> | { ok: false; code: 'SOURCE_HEALTH_UNAVAILABLE' };
      try { value = ledger[command.method](command.payload, new Set(command.visible), command.aliases); }
      catch (error) {
        void error; // SQLite details are private to the worker.
        reply({ type: 'read-failed' });
        value = { ok: false, code: 'SOURCE_HEALTH_UNAVAILABLE' };
      }
      reply({ type: 'result', id: command.id, value });
      break;
    }
    case 'close':
      try { ledger.close(); } finally { port.close(); }
      break;
  }
});
