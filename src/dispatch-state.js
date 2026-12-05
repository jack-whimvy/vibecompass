import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from './relay-mark.js';
import { describeMarkedProcesses, findMarkedProcesses, inspectTurnProcesses, lockHolderAlive, processStartTime, readRelayState, RELAY_TURN_MARKER, turnProcessesState, turnProcessesText, turnUnfinished, writeUnfinished } from './relay-state.js';
import { withMemoryRootLock } from './serialization.js';

// D-425 item 11: a dispatched run's state lives under the memory root's
// local-only `state/dispatch/`, keyed by the lane id its go names, since it
// starts before the builder opens the lane and outlives the lane's folder at a
// close go. Everything here is local scratch (D-278), never pushed:
// - `<lane-id>/lock.json`, the dispatch lock: one live run per lane;
// - `<lane-id>/record.json`, the lane's gos and runs, each run with every
//   stop, replaced whole at each step and recorded before the step starts
//   (D-281);
// - `<lane-id>/runs/<run-id>/`, a run's scratch: the verified prompt bytes or
//   the owner's text, and the turn logs;
// - `<lane-id>/closed.json`, written by a close go's close-session;
// - `history.jsonl`, one line per ended run, which no command removes.

export const DISPATCH_RECORD_FORMAT = 1;
export const DISPATCH_TURN_KINDS = ['lane', 'answer', 'close'];

export function dispatchRoot(rootDir) {
  return path.join(rootDir, 'state', 'dispatch');
}

export function laneDispatchDir(rootDir, laneId) {
  return path.join(dispatchRoot(rootDir), laneId);
}

export function dispatchLockPath(rootDir, laneId) {
  return path.join(laneDispatchDir(rootDir, laneId), 'lock.json');
}

export function dispatchRecordPath(rootDir, laneId) {
  return path.join(laneDispatchDir(rootDir, laneId), 'record.json');
}

export function runScratchDir(rootDir, laneId, runId) {
  return path.join(laneDispatchDir(rootDir, laneId), 'runs', runId);
}

export function closedMarkPath(rootDir, laneId) {
  return path.join(laneDispatchDir(rootDir, laneId), 'closed.json');
}

export function historyPath(rootDir) {
  return path.join(dispatchRoot(rootDir), 'history.jsonl');
}

async function exists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false;
    throw error;
  }
}

export function emptyDispatchRecord(laneId) {
  return { format: DISPATCH_RECORD_FORMAT, lane: laneId, conversation_id: null, mode: null, gos: [], runs: [] };
}

/** The lane's dispatch record, or null when the lane was never dispatched. */
export async function readDispatchRecord(rootDir, laneId) {
  let source;
  try {
    source = await readFile(dispatchRecordPath(rootDir, laneId), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw error;
  }
  try {
    const record = JSON.parse(source);
    if (!record || typeof record !== 'object' || record.format !== DISPATCH_RECORD_FORMAT || !Array.isArray(record.gos) || !Array.isArray(record.runs)) {
      throw new Error('not a dispatch record this package reads');
    }
    return record;
  } catch (error) {
    const wrapped = new Error(`${dispatchRecordPath(rootDir, laneId)} can't be read (${error instanceof Error ? error.message : String(error)}).`);
    wrapped.unreadable = true;
    throw wrapped;
  }
}

export async function saveDispatchRecord(rootDir, laneId, record) {
  const next = { ...record, format: DISPATCH_RECORD_FORMAT, updated_at: new Date().toISOString() };
  await mkdir(laneDispatchDir(rootDir, laneId), { recursive: true });
  await writeFileAtomic(dispatchRecordPath(rootDir, laneId), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** A copy of the record with one run replaced by `patch` applied to it. */
export function withRun(record, runId, patch) {
  return { ...record, runs: record.runs.map((run) => (run.id === runId ? { ...run, ...patch } : run)) };
}

export function findRun(record, runId) {
  return record?.runs.find((run) => run.id === runId) ?? null;
}

export function findGo(record, goId) {
  return record?.gos.find((go) => go.id === goId) ?? null;
}

export function latestRun(record) {
  return record?.runs.at(-1) ?? null;
}

// ---------------------------------------------------------------------------
// The dispatch lock

async function readLockFile(filePath) {
  let source;
  try {
    source = await readFile(filePath, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { missing: true };
    return { unreadable: true, error };
  }
  try {
    const record = JSON.parse(source);
    if (!record || typeof record !== 'object') throw new Error('not an object');
    return { record };
  } catch (error) {
    return { unreadable: true, error };
  }
}

export async function readDispatchLock(rootDir, laneId) {
  return readLockFile(dispatchLockPath(rootDir, laneId));
}

/**
 * Whether a live run holds the lane's dispatch lock. An unreadable lock counts
 * as held, so nothing takes the lane on a guess.
 */
export async function dispatchLockState(rootDir, laneId, table) {
  const lock = await readDispatchLock(rootDir, laneId);
  if (lock.missing) return { held: false, live: false, record: null };
  if (lock.unreadable) return { held: true, live: true, unreadable: true, record: null };
  const live = await lockHolderAlive(table, lock.record);
  return { held: true, live, record: lock.record };
}

async function createExclusive(filePath, record) {
  const handle = await open(filePath, 'wx');
  try {
    await handle.writeFile(`${JSON.stringify(record, null, 2)}\n`, 'utf8');
  } finally {
    await handle.close();
  }
}

/**
 * Takes the lane's dispatch lock for a go command, under the memory-root lock
 * so two go commands can't both take it. A live holder refuses. A dead
 * holder's lock is taken over only when `releasable` (given the old lock
 * record) says the run it names left nothing unsettled; otherwise its reason
 * refuses.
 */
export async function acquireDispatchLock({ rootDir, laneId, runId, token, table, releasable = async () => ({ ok: true }) }) {
  const filePath = dispatchLockPath(rootDir, laneId);
  const record = { lane: laneId, run_id: runId, token, pid: process.pid, process_started_at: await processStartTime(table, process.pid).catch(() => null), at: new Date().toISOString() };
  return withMemoryRootLock(rootDir, 'dispatch', async () => {
    await mkdir(path.dirname(filePath), { recursive: true });
    try {
      await createExclusive(filePath, record);
      return { filePath, record, tookOver: null };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const existing = await readLockFile(filePath);
    if (existing.missing) {
      await createExclusive(filePath, record);
      return { filePath, record, tookOver: null };
    }
    if (existing.unreadable) {
      const refusal = new Error(`${filePath} exists but can't be read, so a dispatched run may hold lane ${laneId}. If no run is going, move it aside and give the go again.`);
      refusal.refused = true;
      throw refusal;
    }
    if (await lockHolderAlive(table, existing.record)) {
      const refusal = new Error(`a dispatched run is live on lane ${laneId} (run ${existing.record.run_id}, process ${existing.record.pid}). One run goes per lane: wait for its stop.`); // D-425 item 11
      refusal.refused = true;
      throw refusal;
    }
    const check = await releasable(existing.record);
    if (!check.ok) {
      const refusal = new Error(check.reason);
      refusal.refused = true;
      throw refusal;
    }
    const aside = `${filePath}.stale-${randomUUID()}`;
    await rename(filePath, aside);
    try {
      await createExclusive(filePath, record);
    } finally {
      await rm(aside, { force: true });
    }
    return { filePath, record, tookOver: existing.record };
  });
}

/**
 * Hands the lock to the detached run: the same token, the run's process id
 * and start time. Replaced whole, so the lock is never absent between them.
 */
export async function handOverDispatchLock(lock, { pid, startedAt }) {
  const record = { ...lock.record, pid, process_started_at: startedAt, handed_over_at: new Date().toISOString() };
  await writeFileAtomic(lock.filePath, `${JSON.stringify(record, null, 2)}\n`);
  return { ...lock, record };
}

/** The lock as the run that holds it sees it: its token and its own process. */
export async function dispatchLockHeldBy({ rootDir, laneId, token, pid = process.pid }) {
  const lock = await readDispatchLock(rootDir, laneId);
  if (!lock.record || lock.record.token !== token || lock.record.pid !== pid) return null;
  return { filePath: dispatchLockPath(rootDir, laneId), record: lock.record };
}

export async function releaseDispatchLock(lock) {
  if (!lock) return;
  const existing = await readLockFile(lock.filePath);
  if (existing.record?.token === lock.record.token) {
    await rm(lock.filePath, { force: true });
  }
}

// ---------------------------------------------------------------------------
// Runs and their turns

/** A turn counts as running until its end is recorded. */
export function dispatchTurnUnfinished(run) {
  return Boolean(run?.turn && !run.turn.ended);
}

/**
 * What became of a run whose holder is gone, from its record and the process
 * table, without sending any signal (D-425 item 11):
 * - `ended`: the run recorded its end;
 * - `settleable`: no turn of it is unfinished, or its turn's process group
 *   has ended and no process outside it carries its marker (D-426), so
 *   recovery may record its end;
 * - `reserved`: its turn's group is active or uncertain, processes outside
 *   its ended group carry its marker (D-426), the table can't be read, or
 *   the turn was recorded without a process and something carrying its id
 *   may still run; nothing may take the lane. `turnProcesses` says what was
 *   seen, for `turnProcessesAdvice` (REL5 pass 1, R1.1; pass 2, R2.1).
 */
export async function inspectStoppedRun(run, table, { settleTurnId = null } = {}) {
  if (!run) return { state: 'ended', reason: 'no run' };
  if (run.ended) return { state: 'ended', reason: 'the run recorded its end' };
  if (!dispatchTurnUnfinished(run)) return { state: 'settleable', reason: 'no turn was running', partial: false };
  const turn = run.turn;
  if (!turn.pgid) {
    // Recorded before its process and never with it: the prompt goes out only
    // after that record, so no model turn ran. The turn's own processes carry
    // its id in their environment; any found, or a process table that can't
    // be read, keeps the lane reserved. With none found, a program the turn
    // started that shows no environment can't be ruled out, so the owner
    // settles it by naming the turn (pass 2, R2.2).
    const marker = `${run.id}/${turn.id}`;
    const found = await findMarkedProcesses(table, marker, 'VIBECOMPASS_DISPATCH_TURN');
    const head = `its ${turn.kind} turn ${turn.id}, started ${turn.started_at ?? 'at an unknown time'}, was never recorded with its process, so its prompt was never sent and no model turn ran`;
    if (!found.ok) return { state: 'reserved', reason: `${head}, and the processes carrying its id couldn't be looked for (${found.reason})`, turnProcesses: { unreadable: true } };
    if (found.verified.length + found.ambiguous.length > 0) {
      // Named as the table shows them, as for a turn's group (REL5 pass 1, R1.1).
      const marked = describeMarkedProcesses(found, { variable: 'VIBECOMPASS_DISPATCH_TURN', marker, lead: `${head}, and ` });
      return { state: 'reserved', reason: marked.reason, turnProcesses: marked };
    }
    if (settleTurnId === turn.id) return { state: 'settleable', reason: 'no process carries its id, and the owner settled it', partial: false, settledByOwner: true };
    return { state: 'reserved', reason: `${head}. No running process carries its id, but a program it started that shows no environment can't be ruled out`, ownerSettle: turn.id };
  }
  // The turn's commands may run in groups of their own, carrying its id (D-426).
  const group = await inspectTurnProcesses(table, { pgid: turn.pgid, pid: turn.pid, startedAt: turn.process_started_at, marker: `${run.id}/${turn.id}`, variable: 'VIBECOMPASS_DISPATCH_TURN' });
  if (group.state === 'ended') return { state: 'settleable', reason: group.reason, partial: Boolean(turn.prompt_sent) };
  return { state: 'reserved', reason: `its ${turn.kind} turn is ${turnProcessesState(group)} (${turnProcessesText(group)})`, turnProcesses: group };
}

/**
 * The relay's turn and write inside a dispatched run, from the lane's
 * relay.json (pass 2, R2.1): the run's own record names only the turn that
 * carried the owner's text, so a relayed turn that outlives the run's process
 * is found here. `reserved` while that turn's group is active or uncertain,
 * while processes outside its ended group carry its marker (D-426), or
 * while it was recorded without its process and something carrying its id
 * may still run (`ownerSettle` names the turn when nothing is found, as for
 * the run's own turn; `turnProcesses` says what was seen, for the advice);
 * `clear` otherwise. `pending` says the relay's state
 * still needs settling before the run's end is recorded: a turn whose group
 * has ended, a write with no end state, or a relay run with no stop. The
 * run's recovery settles it with the relay's own recovery, without a signal
 * (pass 3, R2.1). `turn` is the relayed turn that was unfinished, if any.
 */
export async function inspectEmbeddedRelay({ rootDir, laneId, runId, table, settleTurnId = null }) {
  let state;
  try {
    state = await readRelayState(path.join(rootDir, 'sessions', 'active', laneId));
  } catch (error) {
    return { state: 'reserved', reason: `the lane's relay state can't be read (${error.message})` };
  }
  if (!state || state.run?.go?.dispatch_run !== runId) return { state: 'clear', reason: null, pending: false, turn: null };
  const runOpen = Boolean(state.run && !state.run.stopped);
  const write = writeUnfinished(state);
  if (!turnUnfinished(state)) {
    return { state: 'clear', reason: null, pending: write || runOpen, turn: null, write };
  }
  const turn = state.turn;
  if (!turn.pgid) {
    // As for the run's own turn (pass 2, R2.2): the relay's turn processes
    // carry its id in their environment.
    const found = await findMarkedProcesses(table, turn.id);
    const head = `the relay inside it left its ${turn.role} turn ${turn.id} for pass ${turn.pass} recorded without its process, so that turn's prompt was never sent and no model turn ran`;
    if (!found.ok) return { state: 'reserved', reason: `${head}, and the processes carrying its id couldn't be looked for (${found.reason})`, turnProcesses: { unreadable: true } };
    if (found.verified.length + found.ambiguous.length > 0) {
      const marked = describeMarkedProcesses(found, { variable: RELAY_TURN_MARKER, marker: turn.id, lead: `${head}, and ` });
      return { state: 'reserved', reason: marked.reason, turnProcesses: marked };
    }
    if (settleTurnId === turn.id) return { state: 'clear', reason: 'no process carries its id, and the owner settled it', pending: true, turn, write, settledByOwner: true };
    return { state: 'reserved', reason: `${head}. No running process carries its id, but a program it started that shows no environment can't be ruled out`, ownerSettle: turn.id };
  }
  const group = await inspectTurnProcesses(table, { pgid: turn.pgid, pid: turn.pid, startedAt: turn.process_started_at, marker: turn.id });
  if (group.state === 'ended') return { state: 'clear', reason: group.reason, pending: true, turn, write };
  return { state: 'reserved', reason: `the relay inside it has its ${turn.role} turn for pass ${turn.pass} ${turnProcessesState(group)} (${turnProcessesText(group)})`, turnProcesses: group };
}

/**
 * A relay's turn or write left unsettled in the lane's relay.json by a relay
 * whose process is gone (pass 4, R4.1): a one-pass relay holds no
 * conversation lock, so a reviewer it left reading the work shows only here.
 * A go refuses while one is there; `review-relay --recover` settles it. Null
 * when nothing is unsettled.
 */
export async function unsettledRelayState(rootDir, laneId) {
  let state;
  try {
    state = await readRelayState(path.join(rootDir, 'sessions', 'active', laneId));
  } catch (error) {
    return { reason: `the lane's relay state can't be read (${error.message})` };
  }
  if (!state) return null;
  const run = state.run?.id ? `run ${state.run.id}` : 'a run';
  if (turnUnfinished(state)) {
    return { reason: `a review relay (${run}) stopped with its ${state.turn.role} turn for pass ${state.turn.pass} unfinished, so that turn may still be ${state.turn.role === 'reviewer' ? 'reading' : 'changing'} the work` };
  }
  if (writeUnfinished(state)) {
    return { reason: `a review relay (${run}) stopped with its write ${state.write.id} unfinished` };
  }
  return null;
}

// ---------------------------------------------------------------------------
// The run history: one line per ended run, appended, never removed.

export async function appendRunHistory(rootDir, entry) {
  await mkdir(dispatchRoot(rootDir), { recursive: true });
  await appendFile(historyPath(rootDir), `${JSON.stringify(entry)}\n`, 'utf8');
}

/**
 * Appends a run's history entry unless one for that run is already there,
 * under the memory-root lock, so a retry after either write leaves exactly
 * one entry. Returns whether it appended.
 */
export async function appendRunHistoryOnce(rootDir, entry) {
  return withMemoryRootLock(rootDir, 'dispatch', async () => {
    if ((await readRunHistory(rootDir, entry.run_id)).length > 0) return false;
    await appendRunHistory(rootDir, entry);
    return true;
  });
}

/** The history entry an ended run's record gives: its last stop. */
export function historyEntryFor(laneId, run) {
  const stop = run.stops?.at(-1) ?? null;
  return { run_id: run.id, lane: laneId, go_id: run.go_id, at: run.ended?.at ?? stop?.at ?? new Date().toISOString(), stop: run.ended?.kind ?? stop?.kind ?? 'interrupted', reason: stop?.reason ?? null, text: stop?.text ?? null, note: stop?.note ?? null };
}

/**
 * Adds the history entry of every ended run in the lane's record that lacks
 * one: a run that recorded its end and stopped before its history line was
 * written gets it here (D-425 item 11). Returns the run ids it added.
 */
export async function reconcileRunHistory(rootDir, laneId) {
  return withMemoryRootLock(rootDir, 'dispatch', async () => {
    const record = await readDispatchRecord(rootDir, laneId).catch(() => null);
    if (!record) return [];
    const added = [];
    const present = new Set((await readRunHistory(rootDir)).map((entry) => entry.run_id));
    for (const run of record.runs) {
      if (!run.ended || present.has(run.id)) continue;
      await appendRunHistory(rootDir, historyEntryFor(laneId, run));
      added.push(run.id);
    }
    return added;
  });
}

/** The history entries for a run id, oldest first. A line that doesn't parse is skipped. */
export async function readRunHistory(rootDir, runId = null) {
  let source;
  try {
    source = await readFile(historyPath(rootDir), 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  const entries = [];
  for (const line of source.split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (!runId || entry?.run_id === runId) entries.push(entry);
    } catch {
      // A torn last line from a crash is skipped; every whole line stands.
    }
  }
  return entries;
}

/** The lane ids with dispatch state. */
export async function listDispatchedLanes(rootDir) {
  let entries;
  try {
    entries = await readdir(dispatchRoot(rootDir), { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
  return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
}

/** The lane and run for a run id, from the lanes' records. */
export async function findRunAnywhere(rootDir, runId) {
  for (const laneId of await listDispatchedLanes(rootDir)) {
    let record;
    try {
      record = await readDispatchRecord(rootDir, laneId);
    } catch {
      continue;
    }
    const run = findRun(record, runId);
    if (run) return { laneId, record, run };
  }
  return null;
}

// ---------------------------------------------------------------------------
// A close go's close-session tells the run where the note went.

export async function writeClosedMark(rootDir, laneId, mark) {
  await mkdir(laneDispatchDir(rootDir, laneId), { recursive: true });
  await writeFileAtomic(closedMarkPath(rootDir, laneId), `${JSON.stringify({ ...mark, at: new Date().toISOString() }, null, 2)}\n`);
}

export async function readClosedMark(rootDir, laneId) {
  try {
    return JSON.parse(await readFile(closedMarkPath(rootDir, laneId), 'utf8'));
  } catch {
    return null;
  }
}

export async function laneIsOpen(rootDir, laneId) {
  return exists(path.join(rootDir, 'sessions', 'active', laneId, 'session.yaml'));
}

/**
 * Removes a closed lane's dispatch state once its runs have ended and their
 * history is written (D-425 item 11): the lane is no longer open, no live run
 * holds its lock, and every run in the record has ended with a history entry.
 * Returns the lanes removed.
 */
export async function removeClosedLaneState(rootDir, table, { except = null } = {}) {
  return withMemoryRootLock(rootDir, 'dispatch', () => removeClosedLaneStateLocked(rootDir, table, { except }));
}

async function removeClosedLaneStateLocked(rootDir, table, { except = null, only = null } = {}) {
  const removed = [];
  for (const laneId of await listDispatchedLanes(rootDir)) {
    if (laneId === except || (only && laneId !== only) || (await laneIsOpen(rootDir, laneId))) continue;
    if (!(await exists(closedMarkPath(rootDir, laneId)))) continue;
    const lock = await dispatchLockState(rootDir, laneId, table);
    if (lock.live) continue;
    let record;
    try {
      record = await readDispatchRecord(rootDir, laneId);
    } catch {
      continue;
    }
    if (!record || record.runs.some((run) => !run.ended)) continue;
    await reconcileRunHistory(rootDir, laneId);
    const history = await readRunHistory(rootDir);
    const recorded = new Set(history.map((entry) => entry.run_id));
    if (record.runs.some((run) => !recorded.has(run.id))) continue;
    await rm(laneDispatchDir(rootDir, laneId), { recursive: true, force: true });
    removed.push(laneId);
  }
  return removed;
}

/**
 * start-session's dispatch check, for a lane id with dispatch state. Returns
 * the refusal, or null to go on.
 * - The id of a lane a dispatched close go closed (close-session's mark names
 *   a run in the record): that lane's state goes first, its runs' history
 *   lines written, or the new lane would inherit its builder conversation and
 *   a dispatch answer would reach it (pass 6, R6.1). While a run of it hasn't
 *   recorded its end or still holds its lock, the new lane is refused.
 * - Any other record is a dispatched lane start's whose builder hasn't opened
 *   the lane: the id is that dispatch's, and only a live turn of its run opens
 *   it, bound as close-session binds a close go's turn: `VIBECOMPASS_DISPATCH_TURN`
 *   names the run and the turn, the record shows that turn live, and the
 *   caller's chain of parent processes reaches the turn's process. Anyone else
 *   is refused, so no lane opened by hand gets that conversation (pass 7, R7.1).
 */
export async function inspectDispatchForStart({ rootDir, laneId, env = process.env, table, pid = process.pid, recover }) {
  return withMemoryRootLock(rootDir, 'dispatch', async () => {
    let record;
    try {
      record = await readDispatchRecord(rootDir, laneId);
    } catch (error) {
      return `lane id ${laneId} has dispatch state whose record can't be read (${error.message}), so a dispatched builder may own the id. Move state/dispatch/${laneId} aside only if no run is going, then start the lane again.`;
    }
    if (!record) return null;
    const mark = await readClosedMark(rootDir, laneId);
    if (mark && findRun(record, mark.run_id)) {
      if ((await removeClosedLaneStateLocked(rootDir, table, { only: laneId })).includes(laneId)) return null;
      const unended = record.runs.find((run) => !run.ended);
      const lock = await dispatchLockState(rootDir, laneId, table);
      const why = unended
        ? `its run ${unended.id} hasn't recorded its end`
        : lock.live
          ? `its run ${lock.record?.run_id ?? 'unknown'} still holds the dispatch lock`
          : 'its runs\' history lines couldn\'t be written';
      return `lane ${laneId} was closed by a dispatched close go (run ${mark.run_id}), and its dispatch state can't go yet: ${why}. A new lane under this id would inherit its builder conversation. Wait for that run's stop, or run \`${recover}\` once its process is gone, then start the lane again.`;
    }
    const named = parseDispatchTurn(env?.VIBECOMPASS_DISPATCH_TURN);
    const own = named ? findRun(record, named.runId) : null;
    if (own && !own.ended && own.turn?.id === named.turnId && !own.turn.ended) {
      const chain = await parentChainReaches(table, pid, { pid: own.turn.pid, startedAt: own.turn.process_started_at });
      if (chain.ok) return null;
      return `lane id ${laneId} belongs to a dispatched lane start, and ${chain.reason}, so this isn't run ${own.id}'s turn. Only that builder's turn opens the lane.`;
    }
    const run = latestRun(record);
    const where = !run ? 'no run of it is recorded' : run.ended ? `its last run, ${run.id}, stopped (${run.ended.kind}) with the lane unopened` : `its run ${run.id} hasn't recorded its end`;
    return `lane id ${laneId} belongs to a dispatched lane start whose builder conversation opens the lane, and ${where}. Only that builder's turn opens it, so the lane keeps its gos and conversation: ${run && !run.ended ? 'wait for the run\'s stop, then ' : ''}answer the builder with \`dispatch answer\` or give a new \`dispatch start\`, or start the lane under another id.`;
  });
}

// ---------------------------------------------------------------------------
// close-session and a dispatched lane (D-425 item 11)

/** The `VIBECOMPASS_DISPATCH_TURN` value, `<run id>/<turn id>`, or null. */
export function parseDispatchTurn(value) {
  const match = /^([0-9a-f]{12})\/([0-9a-f]{12})$/.exec(String(value ?? '').trim());
  return match ? { runId: match[1], turnId: match[2] } : null;
}

/**
 * Whether the chain of parent processes from `pid` reaches the process
 * `target` names, matched by its process id and start time. A table that
 * can't be read, a chain that breaks, or a loop fails closed.
 */
export async function parentChainReaches(table, pid, target) {
  if (!target?.pid || !target.startedAt || typeof table?.listParents !== 'function') return { ok: false, reason: 'the turn recorded no process to look for' };
  let rows;
  try {
    rows = await table.listParents();
  } catch (error) {
    return { ok: false, reason: `the process table couldn't be read (${error instanceof Error ? error.message : String(error)})` };
  }
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const seen = new Set();
  let current = pid;
  while (current > 1 && !seen.has(current)) {
    seen.add(current);
    const row = byPid.get(current);
    if (!row) break;
    if (row.pid === target.pid && row.startedAt === target.startedAt) return { ok: true, reason: null };
    current = row.ppid;
  }
  return { ok: false, reason: `this process's chain of parents doesn't reach the turn's process ${target.pid}` };
}

/**
 * close-session's dispatch check (D-425 item 11). It refuses while a
 * dispatched run on the lane is live or left a run unsettled, naming the
 * recovery. The one exception is the live turn of the run's close go, bound
 * three ways: `VIBECOMPASS_DISPATCH_TURN` names the run and the turn; the
 * record shows that turn live and its go carrying the close flag; and the
 * caller's chain of parent processes reaches the turn's recorded process.
 * Returns `{ refusal, closeGo, record }`; a lane never dispatched gets
 * `{ refusal: null, closeGo: null, record: null }` and closes as before.
 */
export async function inspectDispatchForClose({ rootDir, laneId, env = process.env, table, pid = process.pid, recover }) {
  let record;
  try {
    record = await readDispatchRecord(rootDir, laneId);
  } catch (error) {
    return { refusal: `close-session is refused: ${error.message} It records the lane's dispatched runs and gos; move it aside only if no run is going.`, closeGo: null, record: null };
  }
  const marker = env?.VIBECOMPASS_DISPATCH_TURN;
  if (marker) {
    const named = parseDispatchTurn(marker);
    const refuse = (why) => ({ refusal: `close-session is refused inside this dispatched turn: ${why}. Only the live turn of a dispatched run's close go may close its lane.`, closeGo: null, record }); // D-425 item 11
    if (!named) return refuse('VIBECOMPASS_DISPATCH_TURN doesn\'t name a run and a turn');
    const run = findRun(record, named.runId);
    if (!run) return refuse(`lane ${laneId} has no dispatched run ${named.runId}`);
    const go = findGo(record, run.go_id);
    if (run.ended || !run.turn || run.turn.id !== named.turnId || run.turn.ended) return refuse(`run ${named.runId}'s live turn isn't ${named.turnId}`);
    if (go?.kind !== 'close') return refuse(`run ${named.runId}'s go is ${go?.kind === 'lane' ? 'a lane start' : 'an answer without the close flag'}, not a close go`);
    const chain = await parentChainReaches(table, pid, { pid: run.turn.pid, startedAt: run.turn.process_started_at });
    if (!chain.ok) return refuse(chain.reason);
    return { refusal: null, closeGo: { run, go, turn: run.turn }, record };
  }
  if (!record) return { refusal: null, closeGo: null, record: null };
  const lock = await dispatchLockState(rootDir, laneId, table);
  if (lock.live) {
    return { refusal: `close-session is refused: a dispatched run is live on lane ${laneId}${lock.record ? ` (run ${lock.record.run_id}, process ${lock.record.pid})` : ''}. Wait for its stop; only its close go's turn may close the lane.`, closeGo: null, record }; // D-425 item 11
  }
  const unsettled = record.runs.find((run) => !run.ended);
  if (unsettled) {
    return { refusal: `close-session is refused: dispatched run ${unsettled.id} on lane ${laneId} stopped without recording its end${dispatchTurnUnfinished(unsettled) ? `, during its ${unsettled.turn.kind} turn` : ''}. Run \`${recover}\` to settle it, then close.`, closeGo: null, record }; // D-425 item 11
  }
  return { refusal: null, closeGo: null, record };
}

function goKindWords(kind) {
  return kind === 'lane' ? 'lane start' : kind === 'close' ? 'close go' : kind === 'relay' ? 'relay go' : 'answer';
}

/**
 * The note's `Go:` lines (D-424 item 6): every go the lane recorded, each
 * naming its run, written only for a lane with at least one dispatch go, so a
 * lane that was never dispatched gets none. Relay gos come from the relay's
 * runs; a relay loop inside a dispatched run is covered by that run's go.
 */
export function renderGoLines({ record, relayRuns = [], formatTime }) {
  if (!record || record.gos.length === 0) return [];
  const entries = [];
  for (const go of record.gos) {
    const parts = [`mode ${go.options.mode}`];
    // A go for one pass past the cap says so where an ordinary go names its ceiling (D-429 item 6).
    if (go.options.reviewer) parts.push(`reviewer ${go.options.reviewer}${go.options.reviewer_model ? ` (${go.options.reviewer_model}${go.options.reviewer_effort ? `, effort ${go.options.reviewer_effort}` : ''})` : ''}, ${go.options.past_cap ? 'one pass past the cap' : `ceiling ${go.ceiling}`}`);
    // The levels a go named or took from the lane start (D-427 item 5).
    if (go.options.builder_effort) parts.push(`builder effort ${go.options.builder_effort}`);
    if (go.options.allow?.length) parts.push(`allowing ${go.options.allow.join(', ')}`);
    if (go.prompt) parts.push(`prompt sha256 ${go.prompt.sha256}`);
    if (go.text) parts.push(`text sha256 ${go.text.sha256}`);
    entries.push({ at: go.at, line: `${goKindWords(go.kind)}, run ${go.run_id}: ${parts.join('; ')}; conversation ${go.conversation ?? 'none'}` });
  }
  for (const run of relayRuns) {
    if (!run?.go || run.go.dispatch_run) continue;
    const kind = run.go.kind === 'past-cap' ? 'one pass past the cap' : `up to ${run.go.ceiling} passes`;
    // A terminal relay go's requested reviewer effort, which its go recorded
    // whether or not a pass followed (D-427 item 5; REL6 pass 1, R1.3).
    const effort = run.go.reviewer_effort ? `; reviewer effort ${run.go.reviewer_effort}` : '';
    entries.push({ at: run.go.at, line: `relay go, run ${run.id}: ${run.go.mode === 'loop' ? 'loop' : 'one pass'}, ${kind}${effort}; conversation ${run.go.conversation ?? 'none'}` });
  }
  entries.sort((left, right) => Date.parse(left.at) - Date.parse(right.at));
  return entries.map((entry) => `Go: ${formatTime(new Date(entry.at))} — ${entry.line}`);
}

/**
 * A lane's dispatched run as the stage reads it (D-425 item 11): whether a
 * live run holds the lane, its step and running turn, a run left unsettled,
 * and its last stop. Null for a lane never dispatched.
 */
export async function readDispatchView(rootDir, laneId, { table } = {}) {
  let record;
  try {
    record = await readDispatchRecord(rootDir, laneId);
  } catch {
    return { live: false, runId: null, step: null, turnKind: null, unsettled: 'the dispatch record can\'t be read', lastStop: null };
  }
  if (!record) return null;
  const run = latestRun(record);
  if (!run) return null;
  const lock = await dispatchLockState(rootDir, laneId, table);
  const live = Boolean(lock.live && lock.record?.run_id === run.id);
  const stop = run.stops?.at(-1) ?? null;
  return {
    live,
    runId: run.id,
    step: run.step ?? null,
    turnKind: run.turn && !run.turn.ended ? run.turn.kind : null,
    unsettled: !live && !run.ended ? `dispatched run ${run.id} stopped without recording its end; run dispatch recover` : null,
    lastStop: stop ? { at: stop.at, kind: stop.kind, reason: stop.reason } : null,
  };
}
