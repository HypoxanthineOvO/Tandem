/**
 * Contract-matrix rows that depend on a real DSH runtime or an unwritten Core
 * seam. Each remains `todo` with the lifecycle question it is blocked on; see
 * OPEN-QUESTIONS.md for candidate hook points (file:line) and the preferred
 * approach. None of these is evidence of a working runtime path.
 */
import test from 'node:test';

test.todo('I02 AgentTeams-only + official model: Main -> Executor/Reviewer success, read-only preset cannot write, no account dependency, manual capacityPools effective (needs Loader/profile runtime; OPEN-QUESTIONS Q6)');
test.todo('I03 both installed + Sidebar: one account selection and one generic journal per attempt, same runtime actual in both UIs (needs runtime + Sidebar; Q1/Q2/Q7)');
test.todo('I04 A->P/P->A install, uninstall either, HMR and duplicate registration: in-flight lease owner does not change, cancellation releases, next request re-probes, duplicate service errors, no dangling aliases (Q1/Q2/Q3)');
test.todo('A03 runtime remainder: saved exact route that disappeared from the catalog may fall back to pure inheritance only when there is no explicit override; a Manager can only be created by Main (Q4)');
test.todo('A05 runtime remainder: an invalid explicit chain/override never partially persists; the transaction rolls back and blocks new delegation (Q5)');
test.todo('R01 restart during fallback/account-switch/backoff: creation authority, logical sticky, account intent, pinRevision, budget and epoch restore without reviving tasks (Q4)');
test.todo('R02 new native model/selection, reset and old VSP journal: clear old sticky, apply only at the next safe boundary, recover old events without rewriting them, unknown source stays unknown (Q4)');
test.todo('R03 fork parent history/ancestor mirrors: actual, tokens and history count only the target session; parent mirrors are filtered by session id; no own request means actualState=not-requested (Q4)');
test.todo('F01 first-request identity/inherited-policy/receipt flush failure: zero native start or dispatch requests; a new child never enters unauthorized execution (Q5)');
test.todo('F02 committed content and native compaction/image recovery: no cross-model/channel/account replay; next-step native recovery is not swallowed (Q2)');
test.todo('F03 cancel backoff/queue and unload capacity gate: no capacity leak, backoff holds no stream slot, FIFO and single release are idempotent (Q2)');
test.todo('S01 second source/pool write failure, CAS conflict and overlay: read back/rollback, stop new delegation while inconsistent, never touch old Teams state (Q5)');
test.todo('S02 native model area takeover/release/in-flight save: models read-only while limits stay writable; update/replace/mutate/direct edit without a capability are rejected, forged owner strings ineffective; release restores editing; on-disk edits surface a conflict (Q3)');
test.todo('U01 Sidebar task-tree direct path: the new RPC and the N-version alias both read actual; N+1 stops calling the old name (Q7)');
test.todo('U02 runtime remainder: Sidebar collaboration Host path and no-Host fallback produce the same RuntimeRow; without Provider quota comes only from the last failure; missing RPC shows unavailable and clears stale values (Q7)');
test.todo('C01 session mode and user-question old logs under an old Core: persistent mode switching stays in Core, missing seam is reported, no plugin-only downgrade (Q5)');
