import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, openSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DISPATCH_BUILDER_MIN_VERSION,
  DISPATCH_FLOOR_DENY_LIST,
  DISPATCH_TURN_VARIABLE,
  GO_COMMAND_RULES,
  RELAY_COMMAND_RULES,
  REVIEWER_TOOLS,
  SUPPORTED_REVIEWER_MODELS,
  SUPPORTED_REVIEWER_VERSIONS,
  TOOL_NAMES,
  answerFrame,
  checkBuilderInit,
  checkDispatchBuilderVersion,
  checkReviewerEffort,
  checkReviewerModel,
  describeReviewerModels,
  claudeUsageLimit,
  cliSpelling,
  denialMatchesDenyList,
  dispatchBuilderLaunch,
  dispatchTurnEnv,
  gateReviewerVersion,
  readClaudeStream,
  readCodexModelCatalog,
  readToolVersion,
  shellWord,
  validateBuilderEffort,
  validateReviewerEffortWord,
  withoutClaudeVariables,
} from './relay-adapters.js';
import {
  acquireDispatchLock,
  appendRunHistoryOnce,
  dispatchLockHeldBy,
  dispatchLockState,
  dispatchTurnUnfinished,
  emptyDispatchRecord,
  findGo,
  findRun,
  findRunAnywhere,
  handOverDispatchLock,
  inspectEmbeddedRelay,
  inspectStoppedRun,
  laneIsOpen,
  latestRun,
  readClosedMark,
  readDispatchRecord,
  readRunHistory,
  reconcileRunHistory,
  releaseDispatchLock,
  removeClosedLaneState,
  runScratchDir,
  unsettledRelayState,
  saveDispatchRecord,
  withRun,
} from './dispatch-state.js';
import { isConversationId, readReadyMark, findingsWaitingForBuilder, shortRound, RELAY_LOCK_FILE } from './relay-mark.js';
import {
  acquireConversationLock,
  acquireLaneLock,
  createProcessTable,
  inspectConversationLock,
  lockHolderAlive,
  processStartTime,
  releaseConversationLock,
  releaseLaneLock,
  turnProcessesAdvice,
} from './relay-state.js';
import { formatMinutes, runTurn } from './relay-turn.js';
import { extractReviewLogLines, parseReviewLog, resolveReviewSettings } from './review-log.js';
import { resolveLaneMarkerContext, validateLaneId } from './lane-marker.js';
import { inferToolingRootForMemoryRoot } from './session.js';
import { parseSimpleYaml } from './simple-yaml.js';
import { withMemoryRootLock } from './serialization.js';

// D-424 and D-425: `vibecompass dispatch`. On the owner's go, given as the
// owner's own act on the exact command, a lane start runs a lane's builder
// headless with `claude -p` from the prompt file whose digest the go carries,
// and an answer sends it the owner's text; the run is detached from the
// command that started it, and `dispatch wait` reports its stop. Each go
// command checks first, records the go, and only then starts the run.

export const DISPATCH_MODES = ['auto', 'acceptEdits', 'default'];
export const DEFAULT_DISPATCH_MODE = 'auto';
export const DEFAULT_OWNER_TURN_TIMEOUT_MINUTES = 240;
export const DISPATCH_GO_SUBCOMMANDS = Object.freeze(['start', 'answer']);
export const RUNNER_PATH = fileURLToPath(new URL('./dispatch-runner.js', import.meta.url));
const WAIT_POLL_MS = 1000;
const RUNNER_READY_TIMEOUT_MS = 20_000;
// How long the wait gives an ended run to let its locks go before printing.
const RUNNER_RELEASE_GRACE_MS = 10_000;

/** The ask rules the package prints for the owner to add (D-424 item 3). */
export function dispatchAskRules() {
  // Running the relay or a go command, not a path that names them (D-427
  // item 7). Claude Code removes quotes before it matches a rule, so a search
  // that holds the words as a separate word still asks, quoted or not; only
  // the package's own check of a refusal reads the raw text (D-428).
  return [...RELAY_COMMAND_RULES, ...GO_COMMAND_RULES];
}

/**
 * Every go command refuses inside a dispatched or relayed builder turn
 * (D-424 item 7): a dispatch start or answer while either turn variable is
 * set, and the relay while a dispatched turn's is (a relayed turn's own
 * refusal covers the relay there).
 */
export function refuseGoInsideTurn(argv, env = process.env) {
  const [command, sub] = argv;
  const dispatched = Boolean(env?.[DISPATCH_TURN_VARIABLE]);
  const relayed = Boolean(env?.VIBECOMPASS_RELAY_TURN);
  if (command === 'dispatch' && DISPATCH_GO_SUBCOMMANDS.includes(sub) && (dispatched || relayed)) {
    throw new Error(`dispatch ${sub} is refused inside a ${dispatched ? 'dispatched' : 'relayed'} builder turn (${dispatched ? DISPATCH_TURN_VARIABLE : 'VIBECOMPASS_RELAY_TURN'} is set). A go is the owner's own act; a builder turn never gives one.`); // D-424 item 7
  }
  if (command === 'review-relay' && dispatched) {
    throw new Error(`review-relay is refused inside a dispatched builder turn (${DISPATCH_TURN_VARIABLE} is set). Running the relay is the owner's go; a builder turn never gives one.`); // D-424 item 7
  }
}

export class DispatchStop extends Error {
  constructor(kind, reason, details = {}) {
    super(reason);
    this.name = 'DispatchStop';
    this.kind = kind;
    this.reason = reason;
    this.details = details;
  }
}

// Stops that are an ordinary end of a run; the wait exits 0 on them.
export const ORDINARY_DISPATCH_STOPS = new Set(['clean', 'cap', 'ceiling', 'builder-question', 'ready', 'closed', 'nothing-open', 'one-pass']);

function newId(bytes = 6) {
  return randomBytes(bytes).toString('hex');
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function exists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

function parseMinutes(value, flag, fallback) {
  if (value === undefined || value === null) return fallback;
  const minutes = Number(value);
  if (!Number.isFinite(minutes) || minutes <= 0) {
    throw new Error(`${flag} must be a positive number of minutes; got "${value}".`);
  }
  return minutes;
}

export function validateDispatchMode(mode, fallback = DEFAULT_DISPATCH_MODE) {
  if (mode === undefined || mode === null) return fallback;
  if (/bypass|dangerous|dontask|plan/i.test(mode)) {
    throw new Error(`--mode ${mode} is refused: a dispatched builder runs in auto, acceptEdits, or default, never a bypass mode.`); // D-425 item 4
  }
  if (!DISPATCH_MODES.includes(mode)) {
    throw new Error(`--mode must be auto, acceptEdits, or default; got "${mode}".`);
  }
  return mode;
}

async function readRoundCap(rootDir) {
  try {
    const config = parseSimpleYaml(await readFile(path.join(rootDir, 'project.yaml'), 'utf8'));
    return resolveReviewSettings(config?.metadata?.workflow?.review).roundCap;
  } catch {
    return resolveReviewSettings(undefined).roundCap;
  }
}

async function resolveRoot(options) {
  const context = await resolveLaneMarkerContext({ cwd: options.cwd, explicitRootDir: options.rootDir ?? null, explicitSessionId: options.sessionId ?? null });
  if (!(await exists(path.join(context.rootDir, 'project.yaml')))) {
    throw new Error(`No project memory at ${context.rootDir}: project.yaml is missing. Pass --root <memory root>.`);
  }
  return context.rootDir;
}

function laneDirOf(rootDir, laneId) {
  return path.join(rootDir, 'sessions', 'active', laneId);
}

/** The words of a go command, spelled with the CLI this process runs, as the owner runs them. */
function goWords(spec, sub, words) {
  return [spec.cli, 'dispatch', sub, '--root', shellWord(spec.rootDir), '--session', shellWord(spec.laneId), ...words].join(' ');
}

function reviewerWords(reviewer, model) {
  return ['--reviewer', reviewer ?? 'codex', '--reviewer-model', model ? shellWord(model) : '<model>'];
}

/** The commands a stop's choices print (D-425 item 6): each go command exactly, with placeholders the project manager fills. */
export function stopCommands(spec) {
  const reviewer = spec.reviewer ?? null;
  const model = spec.reviewerModel ?? null;
  return {
    answer: (extra = []) => goWords(spec, 'answer', ['--text', "'<your answer>'", ...extra]),
    answerWithRelay: () => goWords(spec, 'answer', ['--text', "'<your answer>'", ...reviewerWords(reviewer, model)]),
    // The go for one pass past the cap: an answer with the flag and a reviewer (D-429 items 1 and 7).
    // It carries the stopped run's reviewer effort, as the relay's command
    // does: left out, an answer takes the lane start's level, which the
    // stopped run's model may not take (pass 1, R1.4).
    pastCap: () => goWords(spec, 'answer', ['--text', "'<your answer>'", '--past-cap', ...reviewerWords(reviewer, model), ...(spec.reviewerEffort ? ['--reviewer-effort', shellWord(spec.reviewerEffort)] : [])]),
    close: () => goWords(spec, 'answer', ['--close', '--text', "'<your close request>'"]),
    relay: (extra = []) => [spec.cli, 'review-relay', '--root', shellWord(spec.rootDir), '--session', shellWord(spec.laneId), ...reviewerWords(reviewer, model), ...(spec.reviewerEffort ? ['--reviewer-effort', shellWord(spec.reviewerEffort)] : []), ...(spec.mode && spec.mode !== 'default' ? ['--builder-mode', spec.mode] : []), '--conversation-closed', ...extra].join(' '),
    recover: () => [spec.cli, 'dispatch', 'recover', '--root', shellWord(spec.rootDir), '--session', shellWord(spec.laneId)].join(' '),
    wait: (runId) => [spec.cli, 'dispatch', 'wait', runId, '--root', shellWord(spec.rootDir)].join(' '),
  };
}

/**
 * Recovery of the lane's last run, before a go takes the lane or on
 * `dispatch recover`: a run whose process is gone and whose turn has ended is
 * settled (its end recorded, its last stop added to the history); one whose
 * turn's group is active or uncertain keeps the lane reserved. It sends no
 * signal (D-425 item 11).
 */
export async function recoverLaneRun({ rootDir, laneId, table, hooks = null, settleTurnId = null }) {
  // Under the memory-root lock, the record read here is the one written:
  // two recoveries, or a recovery and a go, can't interleave (D-425 item 11).
  return withMemoryRootLock(rootDir, 'dispatch', () => recoverLaneRunLocked({ rootDir, laneId, table, hooks, settleTurnId }));
}

async function recoverLaneRunLocked({ rootDir, laneId, table, hooks, settleTurnId }) {
  await reconcileRunHistory(rootDir, laneId);
  const record = await readDispatchRecord(rootDir, laneId);
  const run = latestRun(record);
  if (!run || run.ended) return { record, settled: null, reserved: null };
  const lock = await dispatchLockState(rootDir, laneId, table);
  if (lock.live && lock.record?.run_id === run.id) return { record, settled: null, reserved: null, live: true };
  if (run.runner?.pid && (await lockHolderAlive(table, { pid: run.runner.pid, process_started_at: run.runner.process_started_at }))) {
    return { record, settled: null, reserved: null, live: true };
  }
  const recoverCommand = stopCommands({ cli: cliSpelling(), rootDir, laneId }).recover();
  const inspected = await inspectStoppedRun(run, table, { settleTurnId });
  if (inspected.state === 'reserved') {
    if (inspected.ownerSettle) {
      return { record, settled: null, reserved: `run ${run.id} on lane ${laneId} stopped without recording its end, and ${inspected.reason}. The lane stays reserved until you settle that turn: \`${recoverCommand} --settle ${inspected.ownerSettle}\`. No other session's process needs stopping.` }; // pass 2, R2.2
    }
    return { record, settled: null, reserved: `run ${run.id} on lane ${laneId} stopped without recording its end, and ${inspected.reason}. The lane stays reserved, and nothing sends a signal: ${turnProcessesAdvice(inspected.turnProcesses, recoverCommand, { fallback: `let those processes finish, or stop any you know to be the turn's, then run \`${recoverCommand}\`` })}.` }; // D-425 item 11, D-426
  }
  // The relay inside the run may hold a turn of its own (pass 2, R2.1), and
  // its state is settled before the run's end is recorded, so the next go can
  // take the conversation lock (pass 3, R2.1).
  const relay = await inspectEmbeddedRelay({ rootDir, laneId, runId: run.id, table, settleTurnId });
  if (relay.state === 'reserved') {
    if (relay.ownerSettle) {
      return { record, settled: null, reserved: `run ${run.id} on lane ${laneId} stopped without recording its end, and ${relay.reason}. The lane and its conversation stay reserved until you settle that turn: \`${recoverCommand} --settle ${relay.ownerSettle}\`. No other session's process needs stopping.` }; // pass 3, R2.1
    }
    return { record, settled: null, reserved: `run ${run.id} on lane ${laneId} stopped without recording its end, and ${relay.reason}. The lane and its conversation stay reserved, and nothing sends a signal: ${turnProcessesAdvice(relay.turnProcesses, recoverCommand, { fallback: `let that turn finish, or stop its processes, then run \`${recoverCommand}\`` })}.` }; // pass 2, R2.1, D-426
  }
  let writeNote = null;
  if (relay.pending) {
    const { recoverDispatchRelay } = await import('./review-relay.js');
    const settledRelay = await recoverDispatchRelay({ rootDir, laneId, runId: run.id, table, settleTurnId, recoverCommand });
    if (settledRelay.reserved) {
      return { record, settled: null, reserved: `run ${run.id} on lane ${laneId} stopped without recording its end, and the relay inside it isn't settled: ${settledRelay.reason}` }; // pass 3, R2.1
    }
    writeNote = settledRelay.writeNote;
  }
  const at = new Date().toISOString();
  const partial = inspected.partial;
  // The reason names the turn that was interrupted: the relay's, when the run
  // stopped inside the relay, not the owner-text turn before it (pass 3, R2.1).
  const relayTurn = relay.turn;
  const reason = relayTurn
    ? `the run's process stopped during the relay's ${relayTurn.role} turn for pass ${relayTurn.pass}, whose process group has ended (${relay.reason}); that turn ${relayTurn.prompt_sent ? 'may have run partly' : 'got no prompt, so no model turn ran'}`
    : dispatchTurnUnfinished(run)
      ? run.stops?.length
        // The run recorded a stop with the turn's processes still there, and
        // left the lane reserved until they ended (D-426).
        ? `the run stopped with its ${run.turn.kind} turn unsettled, and that turn's processes have since ended (${inspected.reason}); the turn ${partial ? 'may have run partly' : 'got no prompt, so no model turn ran'}`
        : `the run's process stopped during its ${run.turn.kind} turn, whose process group has ended (${inspected.reason}); the turn ${partial ? 'may have run partly' : 'got no prompt, so no model turn ran'}`
      : run.step === 'relay' || relay.pending
        ? 'the run\'s process stopped inside the relay, with no turn running'
        : run.turn
          ? `the run's process stopped after its ${run.turn.kind} turn ended, before recording its stop`
          : run.runner ? 'the run\'s process stopped before its first turn started' : 'the run never started: the go command stopped before handing it over';
  // A close go's turn that closed the lane before the run recorded its stop:
  // the closure stands, so recovery says so, keeps the note for the history,
  // and offers no go (pass 5, R5.1).
  const closure = await laneClosedByCloseGo(rootDir, laneId, record);
  const ending = closure
    ? ` Lane ${laneId} closed in the close go's turn${closure.note ? `; its note is ${closure.note}` : ''}. Recovery recorded the run's end; the lane is closed, so no go continues it.`
    : ` Recovery recorded its end${relay.pending ? ' and settled the relay\'s state' : ''}; a new go continues.`;
  const text = `Run ${run.id} on lane ${laneId} stopped: ${reason}.${writeNote ? ` ${writeNote}` : ''}${ending}`;
  const turn = run.turn && !run.turn.ended ? { ...run.turn, ended: { at, how: inspected.settledByOwner ? 'prompt never sent; settled by the owner' : 'observed ended by recovery' }, possibly_partial: partial } : run.turn;
  const stop = { at, kind: 'interrupted', reason, text, ...(closure ? { note: closure.note } : {}) };
  // A test seam: a pause between reading the record and writing it.
  if (hooks?.beforeRecoverySave) await hooks.beforeRecoverySave();
  let next = withRun(record, run.id, { turn, step: 'stopped', stops: [...(run.stops ?? []), stop], ended: { at, kind: 'interrupted', by: 'recovery' } });
  next = await saveDispatchRecord(rootDir, laneId, next);
  await appendRunHistoryOnce(rootDir, { run_id: run.id, lane: laneId, go_id: run.go_id, at, stop: 'interrupted', reason, text, note: closure?.note ?? null });
  return { record: next, settled: { runId: run.id, text, closed: closure }, reserved: null };
}

/**
 * Whether the lane's close go closed it: the lane isn't open, and
 * close-session's mark says so, or the last run is a close go's. A lane
 * start's run before its first turn opens the lane is neither (pass 5, R5.1).
 */
async function laneClosedByCloseGo(rootDir, laneId, record) {
  if (await laneIsOpen(rootDir, laneId)) return null;
  const mark = await readClosedMark(rootDir, laneId);
  if (mark) return { note: mark.note ?? null };
  const run = latestRun(record);
  const go = run ? record.gos.find((item) => item.id === run.go_id) : null;
  return go?.kind === 'close' ? { note: null } : null;
}

// ---------------------------------------------------------------------------
// The go commands

/**
 * `dispatch start` and `dispatch answer`. Checks first, refusing with the
 * reason and recording nothing; then takes the dispatch lock, records the go
 * and the run, starts the run detached, hands it the lock, and returns at
 * once with the run's id and the wait command (D-424 item 6, D-425 item 2).
 */
export async function runDispatchGo(options, deps = {}) {
  const io = deps.io ?? { stdout: process.stdout, stderr: process.stderr };
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const table = deps.table ?? createProcessTable();
  const supported = deps.supportedReviewerVersions ?? SUPPORTED_REVIEWER_VERSIONS;
  const out = (line = '') => io.stdout.write(`${line}\n`);
  const action = options.action;
  if (!DISPATCH_GO_SUBCOMMANDS.includes(action)) throw new Error(`dispatch ${action} is not a go command.`);
  refuseGoInsideTurn(['dispatch', action], env);
  if (platform !== 'darwin') {
    throw new Error(`dispatch runs on macOS only, like the review relay, until an acceptance run on ${platform === 'win32' ? 'Windows' : platform === 'linux' ? 'Linux' : platform} is recorded. Start the builder by hand meanwhile.`); // D-425 item 12
  }
  if (!options.sessionId) throw new Error(`Name the lane with --session <lane-id>: a go names its lane every time.`);
  const laneId = validateLaneId(options.sessionId);
  const rootDir = await resolveRoot(options);
  const cli = deps.cli ?? cliSpelling();

  // The options the go carries, each from its command line only.
  const close = action === 'answer' && Boolean(options.close);
  let reviewer = options.reviewer ?? (options.reviewerModel ? 'codex' : null);
  if (reviewer && !REVIEWER_TOOLS.includes(reviewer)) throw new Error(`--reviewer must be codex or claude; got "${reviewer}".`);
  if (close && reviewer) throw new Error('A close go names no reviewer: --close and --reviewer go in different gos.'); // D-424 item 4
  // A go for one pass past the cap is an answer with a reviewer (D-429 items
  // 1 and 2); whether the lane has reached the cap is checked at admission.
  const pastCap = Boolean(options.pastCap);
  if (pastCap && action === 'start') throw new Error('dispatch start takes no --past-cap: a lane start opens a new lane, which has run no pass. Nothing was recorded or started.');
  if (pastCap && close) throw new Error('--past-cap and --close go in different gos: a close go runs no pass. Nothing was recorded or started.');
  if (pastCap && !reviewer) throw new Error('--past-cap needs a reviewer in the same go: name --reviewer-model (and --reviewer) with it, since the go is for one more reviewer pass. Nothing was recorded or started.');
  if (reviewer === 'codex' && !options.reviewerModel) throw new Error(`The Codex reviewer needs --reviewer-model <model>: Codex reports no model, and the relay ignores the model your Codex settings name. Name the model listed with your Codex version; listed on ${platform}: ${describeReviewerModels('codex', platform, deps.supportedReviewerModels ?? SUPPORTED_REVIEWER_MODELS)}.`); // REL9 pass 3, R3.1
  const builderTimeout = parseMinutes(options.builderTimeout, '--builder-timeout', DEFAULT_OWNER_TURN_TIMEOUT_MINUTES);
  const reviewerTimeout = options.reviewerTimeout === undefined ? null : parseMinutes(options.reviewerTimeout, '--reviewer-timeout', null);
  const relayBuilderTimeout = options.relayBuilderTimeout === undefined ? null : parseMinutes(options.relayBuilderTimeout, '--relay-builder-timeout', null);
  const allow = (options.allow ?? []).map((rule) => String(rule));
  for (const rule of allow) {
    if (!/^[A-Za-z][A-Za-z0-9_]*(\(.*\))?$/.test(rule)) throw new Error(`--allow takes a Claude Code permission rule such as "Bash(npm test *)"; got "${rule}".`);
    if (/bypass|dangerous/i.test(rule)) throw new Error(`--allow ${rule} is refused.`);
  }
  // The effort levels (D-427 items 1–4), each from the command line only: a
  // named builder level is one Claude Code takes, and a reviewer level needs
  // a reviewer in the same go.
  const namedBuilderEffort = validateBuilderEffort(options.builderEffort);
  const namedReviewerEffort = validateReviewerEffortWord(options.reviewerEffort);
  if (namedReviewerEffort && !reviewer) {
    throw new Error('--reviewer-effort needs a reviewer in the same go: name --reviewer-model (and --reviewer) with it. Nothing was recorded or started.'); // D-427 item 4
  }

  let promptBytes = null;
  let promptDigest = null;
  let text = null;
  if (action === 'start') {
    if (!options.promptFile) throw new Error('A lane start names its prompt file: --prompt <file> --sha256 <digest>.');
    const expected = String(options.sha256 ?? '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) throw new Error('A lane start carries the prompt file\'s SHA-256 digest: --sha256 <64 hex digits> (shasum -a 256 <file>).'); // D-424 item 2
    const promptPath = path.resolve(options.cwd ?? process.cwd(), options.promptFile);
    // The file is read once, here; these bytes are the ones checked, kept, and sent.
    promptBytes = await readFile(promptPath).catch((error) => {
      throw new Error(`The prompt file ${promptPath} can't be read (${error.code ?? error.message}); nothing was recorded or started.`);
    });
    promptDigest = sha256(promptBytes);
    if (promptDigest !== expected) {
      throw new Error(`dispatch start is refused: ${promptPath} has SHA-256 ${promptDigest}, not the ${expected} the go names, so it changed after the go was prepared. Nothing was recorded or started.`); // D-424 item 2
    }
    if (promptBytes.length === 0) throw new Error(`dispatch start is refused: ${promptPath} is empty.`);
    options.promptPath = promptPath;
  } else {
    text = typeof options.text === 'string' ? options.text : '';
    if (!text.trim()) throw new Error('An answer carries the owner\'s text inline: --text "<the owner\'s words>".'); // D-424 item 2
  }

  // The tools' versions, read before anything is recorded.
  const claudeVersion = await readToolVersion('claude', { env });
  if (claudeVersion.missing) throw new Error(`dispatch ${action} is refused: claude wasn't found on PATH, and a dispatched builder is Claude Code ${DISPATCH_BUILDER_MIN_VERSION} or later. Nothing was recorded or started.`);
  const gate = checkDispatchBuilderVersion({ version: claudeVersion.ok ? claudeVersion.version : null });
  if (!gate.ok) throw new Error(`dispatch ${action} is refused: ${gate.message} Nothing was recorded or started.`);
  let reviewerVersion = null;
  if (reviewer) {
    // One walk of PATH as the OS walks it: the install that runs, run once,
    // gives the version the gate checks and the refusal names, and a file
    // that can't start, or a search that stops, is named with its path, not
    // "wasn't found on PATH" (pass 1, R1.4; pass 3, R2.2, R3.1).
    const reviewerGate = await gateReviewerVersion({ tool: reviewer, platform, supported, otherTool: REVIEWER_TOOLS.find((tool) => tool !== reviewer), env });
    reviewerVersion = { ok: Boolean(reviewerGate.version), version: reviewerGate.version };
    if (!reviewerGate.ok) throw new Error(`dispatch ${action} is refused: ${reviewerGate.message} Nothing was recorded or started.`);
    // The model must be one the installed version was checked with (REL9).
    const modelGate = checkReviewerModel({ tool: reviewer, platform, version: reviewerGate.version, model: options.reviewerModel ?? null, models: deps.supportedReviewerModels ?? SUPPORTED_REVIEWER_MODELS });
    if (!modelGate.ok) throw new Error(`dispatch ${action} is refused: ${modelGate.message} Nothing was recorded or started.`);
  }

  // An answer that names no level takes the lane start's, as --mode does
  // (D-427 item 4); the lane start's levels never change after it, so they
  // are read here, before admission, for the reviewer's check.
  const laneStartRecord = action === 'answer' ? await readDispatchRecord(rootDir, laneId).catch(() => null) : null;
  const builderEffort = namedBuilderEffort ?? (action === 'answer' ? laneStartRecord?.builder_effort ?? null : null);
  const reviewerEffort = reviewer ? namedReviewerEffort ?? (action === 'answer' ? laneStartRecord?.reviewer_effort ?? null : null) : null;
  if (reviewerEffort) {
    const effortGate = checkReviewerEffort({
      tool: reviewer,
      model: options.reviewerModel,
      effort: reviewerEffort,
      catalog: reviewer === 'codex' ? await (deps.readCodexModelCatalog ?? readCodexModelCatalog)('codex', { env }) : null,
    });
    if (!effortGate.ok) {
      const inherited = namedReviewerEffort ? '' : ` The level is the lane start's; name another with --reviewer-effort.`;
      throw new Error(`dispatch ${action} is refused: ${effortGate.message}${inherited} Nothing was recorded or started.`); // D-427 items 2 and 4
    }
  }

  // Admission, under the memory-root lock (D-425 item 11): closed lanes' state
  // is cleared, the record is read, the last run recovered, the checks that
  // need the record run, the dispatch lock is taken, and the go and the run
  // are recorded, all against the same record, so no recovery or second go
  // can interleave. Every refusal here records nothing of this go.
  const runId = newId();
  const goId = newId();
  const token = newId(16);
  const laneDir = laneDirOf(rootDir, laneId);
  const admitted = await withMemoryRootLock(rootDir, 'dispatch', async () => {
    await removeClosedLaneState(rootDir, table);
    let current = await readDispatchRecord(rootDir, laneId).catch((error) => {
      throw new Error(`dispatch ${action} is refused: ${error.message} Nothing was recorded or started.`);
    });
    if (action === 'start' && (await laneIsOpen(rootDir, laneId))) {
      throw new Error(`dispatch start is refused: lane ${laneId} is already open. A lane start opens a new lane; answer the open lane's builder with dispatch answer, or continue it by hand. Nothing was recorded or started.`); // D-425 item 2
    }
    if (close && !(await laneIsOpen(rootDir, laneId))) {
      throw new Error(`dispatch answer --close is refused: lane ${laneId} isn't open, so there is nothing to close. Nothing was recorded or started.`);
    }
    if (action === 'answer' && !current?.conversation_id) {
      throw new Error(`dispatch answer is refused: lane ${laneId} has no dispatched builder conversation. Start it with dispatch start, or answer in the builder's own window. Nothing was recorded or started.`);
    }
    const mode = validateDispatchMode(options.mode, action === 'answer' ? (current?.mode ?? DEFAULT_DISPATCH_MODE) : DEFAULT_DISPATCH_MODE);
    // The levels an answer takes from the lane start were read, and checked
    // against the catalog, before this lock: the record admitted here must be
    // the same conversation's and give the same levels, or the go is refused
    // (pass 1, R1.3).
    if (action === 'answer') {
      const admittedReviewer = reviewer ? namedReviewerEffort ?? current?.reviewer_effort ?? null : null;
      const admittedBuilder = namedBuilderEffort ?? current?.builder_effort ?? null;
      if ((laneStartRecord?.conversation_id ?? null) !== (current?.conversation_id ?? null) || admittedReviewer !== reviewerEffort || admittedBuilder !== builderEffort) {
        throw new Error(`dispatch answer is refused: lane ${laneId}'s dispatch record changed while the go was being checked, so the levels it takes from the lane start can't be confirmed. Give the go again. Nothing was recorded or started.`);
      }
    }

    // The last run: settled if its process is gone and its turn ended; a turn
    // still running keeps the lane reserved. No signal is sent.
    if (current) {
      const recovered = await recoverLaneRun({ rootDir, laneId, table });
      if (recovered.live) {
        const run = latestRun(current);
        throw new Error(`dispatch ${action} is refused: a dispatched run is live on lane ${laneId} (run ${run.id}). One run goes per lane: wait for its stop with \`${stopCommands({ cli, rootDir, laneId }).wait(run.id)}\`. Nothing was recorded or started.`); // D-425 item 11
      }
      if (recovered.reserved) throw new Error(`dispatch ${action} is refused: ${recovered.reserved} Nothing was recorded or started.`);
      if (recovered.settled) out(recovered.settled.text);
      current = recovered.record;
      // A lane its close go closed, whether its run recorded the stop or
      // recovery just did: its state goes as a closed lane's does, and its
      // conversation takes no answer (pass 5, R5.1).
      const closure = await laneClosedByCloseGo(rootDir, laneId, current);
      if (closure) {
        await removeClosedLaneState(rootDir, table);
        if (action === 'answer') {
          throw new Error(`dispatch answer is refused: lane ${laneId} closed in its close go's turn${closure.note ? `; its note is ${closure.note}` : ''}, so its builder conversation takes no answer. A new lane starts with dispatch start. Nothing was recorded or started.`);
        }
        current = await readDispatchRecord(rootDir, laneId);
        if (current) {
          throw new Error(`dispatch start is refused: lane ${laneId} closed, and its dispatch state stays until its last run lets its lock go. Give the go again then. Nothing was recorded or started.`);
        }
      }
    }

    // A go for one pass past the cap needs an open lane that has run the
    // cap's passes: the count and the cap are read here, with the go's other
    // checks, and below the cap it is refused as the relay's own --past-cap
    // is (D-429 item 2).
    let pastCapPass = null;
    if (pastCap) {
      const wip = (await laneIsOpen(rootDir, laneId)) ? await readWip(rootDir, laneId) : null;
      if (wip === null) {
        throw new Error(`dispatch answer --past-cap is refused: lane ${laneId} isn't open, so it has run no pass. Nothing was recorded or started.`);
      }
      const parsedLog = parseReviewLog(extractReviewLogLines(wip).lines);
      if (!parsedLog.ok) {
        throw new Error(`dispatch answer --past-cap is refused: lane ${laneId}'s review log is malformed at wip.md line ${parsedLog.malformed.lineNumber} (${parsedLog.malformed.reason}), so its passes can't be counted. Nothing was recorded or started.`);
      }
      const cap = await readRoundCap(rootDir);
      if (parsedLog.passCount < cap) {
        throw new Error(`dispatch answer --past-cap is refused: lane ${laneId} has run ${parsedLog.passCount} of ${cap} passes, below the cap. Give the go without --past-cap. Nothing was recorded or started.`); // D-429 item 2
      }
      pastCapPass = parsedLog.passCount + 1;
    }

    // A relay in a terminal on the lane, or one holding the conversation, refuses.
    const relayLock = await readJson(path.join(laneDir, RELAY_LOCK_FILE));
    if (relayLock && (await lockHolderAlive(table, relayLock))) {
      throw new Error(`dispatch ${action} is refused: a review relay is running on lane ${laneId} (process ${relayLock.pid}, run ${relayLock.run_id}). Let it stop first. Nothing was recorded or started.`); // D-425 item 11
    }
    // A relay whose process is gone may have left its reviewer reading the
    // work, with no conversation lock to show it (pass 4, R4.1).
    const unsettledRelay = await unsettledRelayState(rootDir, laneId);
    if (unsettledRelay) {
      throw new Error(`dispatch ${action} is refused: ${unsettledRelay.reason}. Let that turn end, then run \`${cli} review-relay --root ${shellWord(rootDir)} --session ${shellWord(laneId)} --recover\`, which settles it without a signal, and give the go again. Nothing was recorded or started.`); // pass 4, R4.1
    }
    if (action === 'answer') {
      // Every reason the run couldn't take the conversation lock refuses here,
      // before the go is recorded (pass 3, R2.1).
      const conversation = await inspectConversationLock({ conversationId: current.conversation_id, table, userInfo: deps.userInfo });
      if (conversation.state === 'live') {
        throw new Error(`dispatch answer is refused: conversation ${current.conversation_id} is in use by a run on lane ${conversation.record.lane} (run ${conversation.record.run_id}). Nothing was recorded or started.`);
      }
      if (conversation.state === 'reserved' || conversation.state === 'unreadable') {
        throw new Error(`dispatch answer is refused: conversation ${current.conversation_id} is still reserved: ${conversation.reason}. Nothing was recorded or started.`);
      }
    }

    const takenLock = await acquireDispatchLock({ rootDir, laneId, runId, token, table }).catch((error) => {
      throw new Error(`dispatch ${action} is refused: ${error.message} Nothing was recorded or started.`);
    });
    try {
      // Recorded before anything starts (D-281): the run's scratch, then the
      // go and the run in the lane's record.
      const scratch = runScratchDir(rootDir, laneId, runId);
      await mkdir(scratch, { recursive: true });
      if (promptBytes) await writeFile(path.join(scratch, 'prompt.txt'), promptBytes);
      if (text !== null) await writeFile(path.join(scratch, 'answer.txt'), text, 'utf8');
      const conversationId = action === 'start' ? randomUUID() : current.conversation_id;
      const callerConversation = typeof env.CLAUDE_CODE_SESSION_ID === 'string' && isConversationId(env.CLAUDE_CODE_SESSION_ID.trim()) ? env.CLAUDE_CODE_SESSION_ID.trim() : null;
      const go = {
        id: goId,
        at: new Date().toISOString(),
        kind: action === 'start' ? 'lane' : close ? 'close' : 'answer',
        lane: laneId,
        run_id: runId,
        builder_conversation: conversationId,
        options: {
          mode,
          reviewer,
          reviewer_model: reviewer ? options.reviewerModel ?? null : null,
          reviewer_effort: reviewerEffort,
          builder_effort: builderEffort,
          close,
          // One pass past the cap (D-429 item 6); absent from an ordinary go.
          ...(pastCap ? { past_cap: true } : {}),
          allow,
          builder_timeout_minutes: builderTimeout,
          reviewer_timeout_minutes: reviewerTimeout,
          relay_builder_timeout_minutes: relayBuilderTimeout,
        },
        ...(promptDigest ? { prompt: { file: options.promptPath, sha256: promptDigest, bytes: promptBytes.length } } : {}),
        ...(text !== null ? { text: { sha256: sha256(Buffer.from(text, 'utf8')), chars: text.length } } : {}),
        // A past-cap go's ceiling is the one pass it covers (D-429 item 6).
        ceiling: reviewer ? pastCapPass ?? await readRoundCap(rootDir) : null,
        conversation: callerConversation,
        claude_code: claudeVersion.version,
        ...(reviewerVersion ? { reviewer_version: reviewerVersion.version } : {}),
      };
      const run = { id: runId, go_id: goId, recorded_at: go.at, started_at: null, runner: null, step: 'starting', turn: null, turns: [], stops: [], ended: null };
      const base = current ?? emptyDispatchRecord(laneId);
      const saved = await saveDispatchRecord(rootDir, laneId, {
        ...base,
        conversation_id: conversationId,
        mode: action === 'start' ? mode : base.mode,
        // The lane start's levels, which an answer naming none takes (D-427 item 4).
        reviewer_effort: action === 'start' ? reviewerEffort : base.reviewer_effort ?? null,
        builder_effort: action === 'start' ? builderEffort : base.builder_effort ?? null,
        gos: [...base.gos, go],
        runs: [...base.runs, run],
      });
      return { record: saved, lock: takenLock, scratch };
    } catch (error) {
      await releaseDispatchLock(takenLock).catch(() => {});
      throw error;
    }
  });
  let { record } = admitted;
  const { lock, scratch } = admitted;

  let spawned = null;
  try {
    // The run starts detached, with its output in its scratch, so neither the
    // owner's `!` line nor the project manager's tool call waits on it.
    const logFd = openSync(path.join(scratch, 'runner.log'), 'a');
    let child;
    try {
      child = spawn(process.execPath, [RUNNER_PATH, rootDir, laneId, runId, token, ...(deps.userInfo?.homedir ? [deps.userInfo.homedir] : [])], {
        cwd: await inferToolingRootForMemoryRoot(rootDir),
        env: withoutClaudeVariables(env),
        detached: true,
        stdio: ['pipe', logFd, logFd],
      });
      const started = await Promise.race([
        once(child, 'spawn').then(() => null),
        once(child, 'error').then(([error]) => error),
      ]);
      if (started) throw started;
    } finally {
      closeSync(logFd);
    }
    spawned = child;
    const startedAt = await processStartTime(table, child.pid).catch(() => null);
    await handOverDispatchLock(lock, { pid: child.pid, startedAt });
    record = await saveDispatchRecord(rootDir, laneId, withRun(record, runId, { runner: { pid: child.pid, process_started_at: startedAt } }));
    child.stdin.on('error', () => {});
    child.stdin.end('go\n');
    child.unref();
  } catch (error) {
    if (spawned) {
      // The run got no hand-over line: it exits without a turn.
      spawned.stdin?.destroy();
    }
    if (record && findRun(record, runId) && !findRun(record, runId).ended) {
      const at = new Date().toISOString();
      const reason = `the run couldn't be started: ${error instanceof Error ? error.message : String(error)}`;
      record = await saveDispatchRecord(rootDir, laneId, withRun(record, runId, { step: 'stopped', stops: [{ at, kind: 'failure', reason, text: reason }], ended: { at, kind: 'failure' } })).catch(() => record);
      await appendRunHistoryOnce(rootDir, { run_id: runId, lane: laneId, go_id: goId, at, stop: 'failure', reason, text: reason, note: null }).catch(() => {});
    }
    await releaseDispatchLock(lock).catch(() => {});
    throw error;
  }

  const commands = stopCommands({ cli, rootDir, laneId });
  const go = findGo(record, goId);
  out(`Dispatched run ${runId} on lane ${laneId}: ${describeGo(go)}.`);
  if (gate.message) out(gate.message);
  out(`Its record: ${path.join(rootDir, 'state', 'dispatch', laneId, 'record.json')}`);
  out(`Wait for its stop (read-only; run it in the background): ${commands.wait(runId)}`);
  return { exitCode: 0, runId, laneId, goId };
}

async function readJson(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** A go's options in words, for its line in the record's summaries and the note. */
export function describeGo(go) {
  const parts = [go.kind === 'lane' ? 'lane start' : go.kind === 'close' ? 'close go' : 'answer'];
  parts.push(`mode ${go.options.mode}`);
  if (go.options.reviewer) parts.push(`reviewer ${TOOL_NAMES[go.options.reviewer] ?? go.options.reviewer}${go.options.reviewer_model ? ` (${go.options.reviewer_model}${go.options.reviewer_effort ? `, effort ${go.options.reviewer_effort}` : ''})` : ''}, ${go.options.past_cap ? 'one pass past the cap' : `ceiling ${go.ceiling}`}`); // D-429 item 6
  else if (go.kind !== 'close') parts.push('no reviewer');
  if (go.options.builder_effort) parts.push(`builder effort ${go.options.builder_effort}`);
  if (go.options.allow?.length) parts.push(`allowing ${go.options.allow.join(', ')}`);
  if (go.prompt) parts.push(`prompt sha256 ${go.prompt.sha256}`);
  if (go.text) parts.push(`text sha256 ${go.text.sha256}`);
  parts.push(go.conversation ? `from conversation ${go.conversation}` : 'from no Claude Code conversation');
  return parts.join(', ');
}

// ---------------------------------------------------------------------------
// The wait (read-only) and recovery

/**
 * `dispatch wait <run-id>`: reads only. It blocks until the run records a
 * stop and prints it; a run that already ended prints its last stop, from the
 * lane's record while it exists and from the run history after
 * (D-425 items 9 and 11).
 */
export async function runDispatchWait(options, deps = {}) {
  const io = deps.io ?? { stdout: process.stdout, stderr: process.stderr };
  const table = deps.table ?? createProcessTable();
  const pollMs = deps.pollMs ?? WAIT_POLL_MS;
  const out = (line = '') => io.stdout.write(`${line}\n`);
  const runId = String(options.runId ?? '').trim();
  if (!/^[0-9a-f]{12}$/.test(runId)) throw new Error('dispatch wait takes the run id a go printed: dispatch wait <run-id>.');
  const rootDir = await resolveRoot(options);
  const deadline = options.timeout === undefined ? null : Date.now() + parseMinutes(options.timeout, '--timeout', null) * 60_000;
  let announced = false;
  let endedSeenAt = null;
  for (;;) {
    const found = await findRunAnywhere(rootDir, runId);
    if (found?.run.ended) {
      // The run lets its locks go just after recording its end, the dispatch
      // lock last: the wait prints the stop once it has, so a go given on the
      // stop isn't refused as a live run. A run that holds on longer than the
      // grace is printed anyway; the next go names it if it is still live.
      // An explicit --timeout bounds the grace too (pass 5, R5.2).
      endedSeenAt ??= Date.now();
      const lock = await dispatchLockState(rootDir, found.laneId, table).catch(() => null);
      const graceLeft = Math.min(endedSeenAt + RUNNER_RELEASE_GRACE_MS, deadline ?? Infinity) - Date.now();
      if (lock?.live && lock.record?.run_id === runId && graceLeft > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, 100, graceLeft)));
        continue;
      }
      // The wait printed a stop the run recorded: 0, whatever its kind (D-427 item 6).
      const stop = found.run.stops.at(-1);
      out(stop?.text ?? `Run ${runId} ended (${found.run.ended.kind}).`);
      return { exitCode: 0, kind: found.run.ended.kind };
    }
    if (!found) {
      const history = await readRunHistory(rootDir, runId);
      if (history.length > 0) {
        const last = history.at(-1);
        out(last.text ?? `Run ${runId} on lane ${last.lane} stopped: ${last.reason}.`);
        return { exitCode: 0, kind: last.stop };
      }
      throw new Error(`No dispatched run ${runId} under ${rootDir}: neither a lane's record nor the run history names it.`);
    }
    const { laneId, run } = found;
    if (!announced) {
      out(`Waiting for run ${runId} on lane ${laneId} (${run.step}${run.turn && !run.turn.ended ? `, ${run.turn.kind} turn` : ''}).`);
      announced = true;
    }
    if (run.runner?.pid && !(await lockHolderAlive(table, { pid: run.runner.pid, process_started_at: run.runner.process_started_at }))) {
      // Read once more: the run may have recorded its stop as it exited.
      const again = await findRunAnywhere(rootDir, runId);
      if (again?.run.ended || !again) continue;
      const recover = stopCommands({ cli: cliSpelling(), rootDir, laneId }).recover();
      const lastStop = again.run.stops?.at(-1);
      if (lastStop) {
        // A stop recorded while a turn's group was still present: the run
        // left the lane reserved.
        out(lastStop.text);
        out(`The run's process has exited with a turn unsettled, so the lane stays reserved; run \`${recover}\` once that turn's processes are gone.`);
        // A stop the run recorded, printed with what it leaves reserved: 0 (D-427 item 6).
        return { exitCode: 0, kind: lastStop.kind };
      }
      // No recorded stop to print: the run's process died without one (D-427 item 6).
      out(`Run ${runId} on lane ${laneId} stopped without recording a stop: its process (${run.runner.pid}) is gone. Nothing is changed by this wait; run \`${recover}\` to settle it.`);
      return { exitCode: 1, kind: 'interrupted' };
    }
    if (!run.runner && run.recorded_at && Date.now() - Date.parse(run.recorded_at) > RUNNER_READY_TIMEOUT_MS) {
      out(`Run ${runId} on lane ${laneId} was recorded but never handed over to its process. Run \`${stopCommands({ cli: cliSpelling(), rootDir, laneId }).recover()}\` to settle it.`);
      return { exitCode: 1, kind: 'interrupted' };
    }
    if (deadline !== null && Date.now() > deadline) {
      out(`Run ${runId} on lane ${laneId} is still going (${run.step}); the wait stopped at its --timeout.`);
      return { exitCode: 2, kind: 'waiting' };
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/** `dispatch recover --session <lane-id>`: inspects and settles; never signals, never starts a turn. */
export async function runDispatchRecover(options, deps = {}) {
  const io = deps.io ?? { stdout: process.stdout, stderr: process.stderr };
  const table = deps.table ?? createProcessTable();
  const out = (line = '') => io.stdout.write(`${line}\n`);
  if (!options.sessionId) throw new Error('Name the lane with --session <lane-id>.');
  const laneId = validateLaneId(options.sessionId);
  const rootDir = await resolveRoot(options);
  return withMemoryRootLock(rootDir, 'dispatch', async () => {
    const removed = await removeClosedLaneState(rootDir, table);
    for (const lane of removed) out(`Removed closed lane ${lane}'s dispatch state; its runs are in the history.`);
    const record = await readDispatchRecord(rootDir, laneId);
    if (!record) {
      out(`Lane ${laneId} has no dispatch state: nothing to recover.`);
      return { exitCode: 0 };
    }
    const recovered = await recoverLaneRun({ rootDir, laneId, table, hooks: deps.hooks ?? null, settleTurnId: options.settle ?? null });
    if (recovered.live) {
      out(`A dispatched run is live on lane ${laneId} (run ${latestRun(record).id}); nothing to recover.`);
      return { exitCode: 0 };
    }
    if (recovered.reserved) {
      out(recovered.reserved);
      return { exitCode: 1 };
    }
    if (recovered.settled) {
      out(recovered.settled.text);
    } else {
      out(`Lane ${laneId}'s runs have all recorded their end: nothing to recover.`);
    }
    // A dead holder's lock with nothing unsettled behind it is let go.
    const lock = await dispatchLockState(rootDir, laneId, table);
    if (lock.held && !lock.live && lock.record) {
      await releaseDispatchLock({ filePath: path.join(rootDir, 'state', 'dispatch', laneId, 'lock.json'), record: lock.record });
      out(`Released the dispatch lock that run ${lock.record.run_id} left behind.`);
    }
    // A run whose close go closed the lane: the lane's state goes now that
    // its end is recorded (pass 5, R5.1).
    if (recovered.settled?.closed) {
      for (const lane of await removeClosedLaneState(rootDir, table)) out(`Removed closed lane ${lane}'s dispatch state; its runs are in the history.`);
    }
    return { exitCode: 0 };
  });
}

// ---------------------------------------------------------------------------
// The run (in the detached process)

function lastMessage(stream) {
  return stream.lastAssistantText ?? (typeof stream.result?.result === 'string' ? stream.result.result : '');
}

function openFindingLines(wip) {
  if (wip === null) return ['- (the lane is not open)'];
  const parsed = parseReviewLog(extractReviewLogLines(wip).lines);
  if (!parsed.ok) return [`- (the review log is malformed at wip.md line ${parsed.malformed.lineNumber})`];
  const open = parsed.findings.filter((finding) => !finding.resolved);
  if (open.length === 0) return ['- none'];
  return open.map((finding) => `- ${finding.id} (${finding.severity}) ${finding.deferredByOwner ? 'deferred by the owner' : `${finding.latestStatus}, waiting for the ${finding.waitingFor}`}: ${finding.finding}`);
}

async function readWip(rootDir, laneId) {
  try {
    return await readFile(path.join(laneDirOf(rootDir, laneId), 'wip.md'), 'utf8');
  } catch {
    return null;
  }
}

function describeDenial(denial) {
  return `${denial.tool_name ?? 'a tool'}${denial.tool_input?.command ? ` \`${String(denial.tool_input.command).slice(0, 200)}\`` : denial.tool_input?.file_path ? ` ${denial.tool_input.file_path}` : ''}`;
}

/**
 * Whether the lane has run the cap's passes with a finding waiting for the
 * reviewer's verdict: where the next pass runs past the cap, and a stop
 * prints the go for it (D-429 item 7).
 */
export function laneAtCapForReviewer(wip, cap) {
  if (wip === null || wip === undefined) return false;
  const parsed = parseReviewLog(extractReviewLogLines(wip).lines);
  if (!parsed.ok || parsed.passCount < cap) return false;
  return parsed.findings.some((finding) => !finding.resolved && !finding.deferredByOwner && finding.waitingFor === 'reviewer');
}

/**
 * The choices each stop prints, each with its exact go (D-425 item 6). At the
 * cap with a finding waiting for the reviewer (`atCap`), the go for one pass
 * past it comes first (D-429 item 7).
 */
function dispatchChoices(kind, commands, { reviewerNamed, atCap = false }) {
  const pastCapGo = `one more pass past the cap, in one go: \`${commands.pastCap()}\``;
  switch (kind) {
    case 'builder-question':
      return [
        // No relay command here: no mark waits for the reviewer.
        ...(atCap ? [pastCapGo] : []),
        `answer its question, one turn and a stop: \`${commands.answer()}\``,
        `answer, then let the relay follow a new mark: \`${commands.answerWithRelay()}\``,
      ];
    case 'ready':
      // At the cap a relay run without the flag would stop at once.
      return atCap
        ? [
          pastCapGo,
          `or relay the round it marked yourself, for that one pass, in your own terminal until it ends: \`${commands.relay(['--past-cap'])}\``,
          `or answer first: \`${commands.answer()}\``,
        ]
        : [
          `relay the round it marked: \`${commands.relay()}\``,
          `or answer first: \`${commands.answer()}\``,
        ];
    case 'refusal':
      return [
        `answer with a change of approach: \`${commands.answer()}\``,
        `give the next turn another mode or an allowed command: \`${commands.answer(['--mode', '<auto|acceptEdits|default>'])}\` or \`${commands.answer(["--allow", "'<rule>'"])}\``,
        `run the refused command yourself with \`!\`, then say so in an answer: \`${commands.answer()}\``,
      ];
    case 'lane':
    case 'conversation':
      return [`answer with what to do: \`${commands.answer()}\``];
    case 'closed':
      return [];
    case 'clean':
      return [`close the lane: \`${commands.close()}\``, `or answer: \`${commands.answer()}\``];
    case 'cap':
      // The relay stopped at the cap after a mark, so its own --past-cap run
      // still works there. With a finding waiting for the reviewer, the
      // dispatched go comes first (D-429 item 7); with none, the stop reads
      // as it did before that go (pass 1, R1.5).
      return atCap
        ? [
          pastCapGo,
          `or run the relay yourself for that pass, in your own terminal until it ends: \`${commands.relay(['--past-cap'])}\``,
          `defer findings: \`${commands.answer()}\` with the deferral in your words, for an owner line`,
          'leave the lane open',
        ]
        : [
          `one more pass past the cap: \`${commands.relay(['--past-cap'])}\``,
          `defer findings: \`${commands.answer()}\` with the deferral in your words, for an owner line`,
          'leave the lane open',
        ];
    case 'ceiling':
      return [`relay again up to the current cap: \`${commands.relay()}\``];
    case 'usage-limit':
      return [`when the limit resets, continue: \`${commands.answer()}\`${reviewerNamed ? ` or \`${commands.answerWithRelay()}\`` : ''}`];
    case 'interrupted':
      return [`settle it: \`${commands.recover()}\`, then give a new go`];
    default:
      return [`continue with an answer: \`${commands.answer()}\``, `settle anything unfinished: \`${commands.recover()}\``];
  }
}

export function renderDispatchStop({ runId, laneId, kind, reason, last = '', denials = [], reported = [], wip = null, choices = [], conversationId = null, note = null, laneClosed = false }) {
  const lines = [`Run ${runId} on lane ${laneId} stopped: ${reason}`];
  if (note) lines.push(`Note: ${note}`);
  if (last) {
    // Whole: the builder's question is its last message (D-425 item 6).
    lines.push('The builder\'s last message:');
    lines.push(last);
  }
  if (denials.length > 0) {
    lines.push(`Refused in the last turn (${denials.length}):`);
    for (const denial of denials) lines.push(`- ${describeDenial(denial)}`);
  }
  if (reported.length > 0) {
    lines.push(`Refused and reported while the run went on (${reported.length}):`);
    for (const denial of reported) lines.push(`- ${describeDenial(denial)}`);
  }
  if (!laneClosed && kind !== 'closed') {
    lines.push('Open findings:');
    lines.push(...openFindingLines(wip));
  }
  if (choices.length > 0) {
    lines.push('Choices:');
    for (const choice of choices) lines.push(`- ${choice}`);
  }
  if (conversationId && !laneClosed && kind !== 'closed') {
    lines.push(`Look in, only while no turn runs, and close the window before the next go: claude --resume ${conversationId}`);
  }
  return lines.join('\n');
}

/**
 * The run: the go's turn carrying the owner's text, then, when the go names a
 * reviewer and the turn marked a round, the relay's loop in this process
 * (D-425 items 3, 6, 8, and 11). Every step is recorded before it starts.
 */
export async function runDispatchedRun({ rootDir, laneId, runId, token, lockHome = null }, deps = {}) {
  const env = deps.env ?? process.env;
  const table = deps.table ?? createProcessTable();
  const log = (line) => process.stdout.write(`${new Date().toISOString()} ${line}\n`);
  const lock = await dispatchLockHeldBy({ rootDir, laneId, token });
  if (!lock) {
    log(`run ${runId}: the dispatch lock isn't this run's; nothing was started.`);
    return 1;
  }
  let record = await readDispatchRecord(rootDir, laneId);
  const run0 = findRun(record, runId);
  const go = findGo(record, run0?.go_id);
  if (!run0 || !go || run0.started_at) {
    log(`run ${runId}: no unstarted run with that id in the record; nothing was started.`);
    await releaseDispatchLock(lock).catch(() => {});
    return 1;
  }
  const save = async (patch) => {
    record = await saveDispatchRecord(rootDir, laneId, withRun(record, runId, patch));
    return findRun(record, runId);
  };
  await save({ started_at: new Date().toISOString(), step: 'running' });
  const cli = cliSpelling();
  const commands = stopCommands({ cli, rootDir, laneId, reviewer: go.options.reviewer, reviewerModel: go.options.reviewer_model, reviewerEffort: go.options.reviewer_effort ?? null, mode: go.options.mode });
  const userInfo = lockHome ? { homedir: lockHome } : os.userInfo();
  const ctx = {
    rootDir, laneId, runId, token, env, table, cli, commands, userInfo, go, log,
    conversationId: record.conversation_id,
    toolingRoot: await inferToolingRootForMemoryRoot(rootDir),
    scratch: runScratchDir(rootDir, laneId, runId),
    active: { group: null, interrupted: false },
    save,
    getRun: () => findRun(record, runId),
    locks: { dispatch: lock, conversation: null, lane: null },
  };
  const onTerm = () => {
    ctx.active.interrupted = true;
    ctx.active.group?.terminate();
  };
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onTerm);
  let stop;
  let reported = [];
  try {
    try {
      ctx.locks.conversation = await acquireConversationLock({ conversationId: ctx.conversationId, rootDir, laneId, runId, token, table, userInfo });
    } catch (error) {
      throw new DispatchStop('refused', `the builder's conversation couldn't be locked: ${error.message}`);
    }
    if (await laneIsOpen(rootDir, laneId)) {
      try {
        // The same check as the go's admission, under the lock that takes it.
        const admit = async () => {
          const unsettledRelay = await unsettledRelayState(rootDir, laneId);
          if (unsettledRelay) throw new Error(`${unsettledRelay.reason}; \`${cliSpelling()} review-relay --root ${shellWord(rootDir)} --session ${shellWord(laneId)} --recover\` settles it`); // pass 4, R4.1
        };
        ctx.locks.lane = await acquireLaneLock({ laneDir: laneDirOf(rootDir, laneId), laneId, runId, token, table, rootDir, admit });
      } catch (error) {
        throw new DispatchStop('refused', `lane ${laneId}'s relay lock couldn't be taken: ${error.message}`);
      }
    }
    const outcome = await ownerTextTurn(ctx);
    if (outcome.stop) {
      stop = outcome.stop;
      reported = outcome.reported ?? [];
    } else {
      stop = await relayAfterTurn(ctx, outcome);
    }
  } catch (error) {
    stop = error instanceof DispatchStop ? error : new DispatchStop('failure', error instanceof Error ? error.message : String(error));
  }
  process.off('SIGTERM', onTerm);
  process.off('SIGINT', onTerm);
  return finishRun(ctx, stop, reported);
}

/** Records the stop, adds the ended run to the history, and releases the run's locks (D-425 item 11). */
async function finishRun(ctx, stop, reported) {
  const { rootDir, laneId, runId } = ctx;
  const at = new Date().toISOString();
  const run = ctx.getRun();
  // A relayed turn the run couldn't see end keeps the lane and conversation
  // reserved, as the run's own turn does (pass 2, R2.1).
  let relay = await inspectEmbeddedRelay({ rootDir, laneId, runId, table: ctx.table }).catch(() => ({ state: 'reserved', reason: 'the relay state couldn\'t be read' }));
  if (relay.state !== 'reserved' && relay.pending) {
    // The relay stopped without settling its own state: settle it here, as
    // recovery would, before the run's end is recorded (pass 3, R2.1).
    const { recoverDispatchRelay } = await import('./review-relay.js');
    const settledRelay = await recoverDispatchRelay({ rootDir, laneId, runId, table: ctx.table, recoverCommand: ctx.commands.recover() }).catch((error) => ({ reserved: true, reason: error.message }));
    if (settledRelay.reserved) relay = { state: 'reserved', reason: settledRelay.reason };
  }
  const unfinished = dispatchTurnUnfinished(run) || relay.state === 'reserved';
  const wip = await readWip(rootDir, laneId);
  // A lane its close go's turn closed, whatever the stop: no choice continues it.
  const closed = stop.details.closed ?? null;
  const reportedAll = [...(run.reported_denials ?? []), ...reported, ...(stop.details.reported ?? [])];
  // At the cap with a finding waiting for the reviewer, the stop prints the
  // go for one pass past it (D-429 item 7).
  const atCap = closed ? false : laneAtCapForReviewer(wip, await readRoundCap(rootDir));
  const text = renderDispatchStop({
    runId,
    laneId,
    kind: stop.kind,
    reason: stop.reason,
    last: stop.details.last ?? '',
    denials: stop.details.denials ?? [],
    reported: reportedAll,
    wip,
    choices: closed ? [] : stop.details.choices ?? dispatchChoices(stop.kind, ctx.commands, { reviewerNamed: Boolean(ctx.go.options.reviewer), atCap }),
    conversationId: ctx.conversationId,
    note: closed?.note ?? null,
    laneClosed: Boolean(closed),
  });
  const record = { at, kind: stop.kind, reason: stop.reason, text };
  await ctx.save({ step: 'stopped', stops: [...(run.stops ?? []), record], reported_denials: reportedAll, ended: unfinished ? null : { at, kind: stop.kind } }).catch((error) => ctx.log(`the stop couldn't be recorded: ${error.message}`));
  if (!unfinished) {
    // Once only: a run whose end is recorded but whose history line is missing
    // gets it from the next go or recovery (D-425 item 11).
    await appendRunHistoryOnce(rootDir, { run_id: runId, lane: laneId, go_id: ctx.go.id, at, stop: stop.kind, reason: stop.reason, text, note: closed?.note ?? null }).catch((error) => ctx.log(`the history couldn't be written: ${error.message}; the next go or \`dispatch recover\` adds it`));
  }
  ctx.log(text);
  // A turn whose group may still be running keeps the lane and conversation
  // reserved: the locks stay with a holder that is gone, and the next go or
  // `dispatch recover` inspects it.
  if (!unfinished) {
    await releaseLaneLock(ctx.locks.lane).catch(() => {});
    await releaseConversationLock(ctx.locks.conversation).catch(() => {});
    await releaseDispatchLock(ctx.locks.dispatch).catch(() => {});
  }
  return ORDINARY_DISPATCH_STOPS.has(stop.kind) ? 0 : 1;
}

async function activeLaneIds(rootDir) {
  const { readdir } = await import('node:fs/promises');
  try {
    const entries = await readdir(path.join(rootDir, 'sessions', 'active'), { withFileTypes: true });
    const ids = [];
    for (const entry of entries) {
      if (entry.isDirectory() && (await exists(path.join(rootDir, 'sessions', 'active', entry.name, 'session.yaml')))) ids.push(entry.name);
    }
    return ids.sort();
  } catch {
    return [];
  }
}

async function laneRuntimeEnv(rootDir, laneId) {
  try {
    const source = await readFile(path.join(laneDirOf(rootDir, laneId), 'session.yaml'), 'utf8');
    const data = parseSimpleYaml(source);
    const port = data?.runtime?.port;
    const tmpDir = data?.runtime?.tmp_dir;
    if (!tmpDir) return null;
    return { VIBECOMPASS_LANE_ID: laneId, VIBECOMPASS_LANE_PORT: String(port ?? ''), VIBECOMPASS_LANE_TMPDIR: tmpDir, PORT: String(port ?? ''), TMPDIR: tmpDir };
  } catch {
    return null;
  }
}

/**
 * The go's turn that carries the owner's text: the first turn starts the
 * conversation with the verified prompt bytes, a later one resumes it with
 * the answer frame (D-425 items 3 and 6). Returns `{ stop }` or, when the
 * turn marked a round and the go names a reviewer, `{ relay: true }`.
 */
async function ownerTextTurn(ctx) {
  const { rootDir, laneId, go, conversationId } = ctx;
  const first = go.kind === 'lane';
  // The run's copy is read once and checked against the digest its go
  // recorded; these checked bytes are what the builder gets. A copy that
  // changed after the go is never sent (D-424 item 2).
  const raw = await readFile(path.join(ctx.scratch, first ? 'prompt.txt' : 'answer.txt'));
  const expected = first ? go.prompt?.sha256 : go.text?.sha256;
  const actual = sha256(raw);
  if (!expected || actual !== expected) {
    throw new DispatchStop('refused', `the run's copy of the ${first ? 'prompt' : 'owner\'s text'} has SHA-256 ${actual}, not the ${expected ?? '(none)'} its go recorded, so it changed after the go and nothing was sent to the builder. Give the go again.`); // D-424 item 2
  }
  const input = first ? raw : answerFrame({ text: raw.toString('utf8'), close: go.kind === 'close', pastCap: Boolean(go.options.past_cap) });
  const laneDir = laneDirOf(rootDir, laneId);
  const lanesBefore = await activeLaneIds(rootDir);
  const markBefore = await readReadyMark(laneDir).catch(() => null);
  const waitingBefore = await waitingFindings(rootDir, laneId);
  const laneEnv = await laneRuntimeEnv(rootDir, laneId);
  const launch = dispatchBuilderLaunch({ conversationId, first, mode: go.options.mode, cli: ctx.cli, extraAllowed: go.options.allow ?? [], effort: go.options.builder_effort ?? null });
  const turnId = newId();
  const logPath = path.join(ctx.scratch, `turn-${turnId}.jsonl`);
  const timeoutMs = go.options.builder_timeout_minutes * 60_000;
  await ctx.save({ step: 'builder-turn', turn: { id: turnId, kind: go.kind, command: launch.command, args: launch.args, pid: null, pgid: null, process_started_at: null, prompt_sent: false, started_at: new Date().toISOString(), ended: null } });
  ctx.log(`${go.kind} turn ${turnId}: ${first ? `starting conversation ${conversationId}` : `resuming conversation ${conversationId}`} in ${go.options.mode} mode`);

  // The stream is read in order: hook events may come before init; anything
  // else, or an init naming another conversation or mode, ends the turn.
  let sawInit = false;
  let earlyProblem = null;
  const onLine = (line) => {
    if (sawInit || earlyProblem) return null;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return null;
    }
    if (event?.type === 'system' && typeof event.subtype === 'string' && event.subtype.startsWith('hook')) return null;
    if (event?.type === 'system' && event.subtype === 'init') {
      sawInit = true;
      earlyProblem = checkBuilderInit({ otherBeforeInit: [], init: event }, { conversationId, mode: go.options.mode });
      return earlyProblem;
    }
    earlyProblem = `the builder's stream had an event (${event?.type ?? 'unknown'}) before init`;
    return earlyProblem;
  };
  const result = await runTurn({
    command: launch.command,
    args: launch.args,
    cwd: ctx.toolingRoot,
    env: dispatchTurnEnv(ctx.env, { runId: ctx.runId, turnId, laneEnv }),
    marker: { variable: DISPATCH_TURN_VARIABLE, value: `${ctx.runId}/${turnId}` },
    input,
    timeoutMs,
    table: ctx.table,
    active: ctx.active,
    logPath,
    onLine,
    onSpawned: async ({ pid, pgid, startedAt }) => {
      await ctx.save({ turn: { ...ctx.getRun().turn, pid, pgid, process_started_at: startedAt, prompt_sent: true } });
    },
  });
  if (result.spawnError) {
    await ctx.save({ turn: { ...ctx.getRun().turn, ended: { at: new Date().toISOString(), how: 'never started' } } });
    throw new DispatchStop('failure', `the builder couldn't start: ${result.spawnError}.`);
  }
  if (result.recordError) {
    await ctx.save({ turn: { ...ctx.getRun().turn, pid: result.pid, pgid: result.pgid, process_started_at: result.startedAt, prompt_sent: false, identity_recorded_late: true, ended: result.groupEnded ? { at: new Date().toISOString(), how: 'prompt never sent' } : null } }).catch(() => {});
    if (!result.groupEnded) throw new DispatchStop('interrupted', `the builder's process couldn't be recorded (${result.recordError}) and ${result.outside ? `the turn ${outsideOver(result.outside)}: ${result.outside.reason}` : 'its group was still present after SIGKILL'}; the lane stays reserved until \`${ctx.commands.recover()}\` finds it gone.`);
    throw new DispatchStop('failure', `the builder's process couldn't be recorded (${result.recordError}), so its stdin was closed empty: no model turn ran.`);
  }
  if (result.outside) {
    // Its group ended, but a command it ran in a group of its own carries its
    // marker (D-426): named, never signaled.
    throw new DispatchStop('interrupted', `the builder's turn ${outsideOver(result.outside)}: ${result.outside.reason}. The run sends no signal outside the turn's group. The lane and conversation stay reserved; ${turnProcessesAdvice(result.outside, ctx.commands.recover())}.`); // D-426, REL5 pass 1, R1.1
  }
  if (!result.groupEnded) {
    throw new DispatchStop('interrupted', `the builder's turn was ended, but its process group (${result.pgid}) was still present after SIGKILL. The lane and conversation stay reserved; when those processes are gone, run \`${ctx.commands.recover()}\`.`);
  }
  const how = result.timedOut ? 'timed out' : result.interrupted ? 'interrupted' : result.aborted ? 'ended by the run' : 'exited';
  const partial = result.promptSent && Boolean(result.timedOut || result.interrupted || result.aborted);
  await ctx.save({
    turn: { ...ctx.getRun().turn, prompt_sent: result.promptSent, ended: { at: new Date().toISOString(), how, exit_code: result.code ?? null }, possibly_partial: partial },
    turns: [...(ctx.getRun().turns ?? []), { id: turnId, kind: go.kind, how, exit_code: result.code ?? null }],
  });
  if (result.interrupted) throw new DispatchStop('interrupted', 'the run was stopped during the builder\'s turn, which may have run partly.');
  if (result.timedOut) throw new DispatchStop('timeout', `the builder's turn ran past ${formatMinutes(timeoutMs)}; its process group was ended, and the turn may have run partly.`);
  if (result.aborted) throw new DispatchStop('failure', `${result.aborted}; the run ended the turn, which may have run partly.`);

  const stream = readClaudeStream(result.stdout);
  const initProblem = checkBuilderInit(stream, { conversationId, mode: go.options.mode });
  if (initProblem) throw new DispatchStop('failure', `${initProblem}.`);
  const limit = claudeUsageLimit(stream, result.code);
  if (limit) throw new DispatchStop('usage-limit', `${limit}. The run stops here; a new go continues once the limit resets.`, { last: lastMessage(stream) });
  if (result.code !== 0 || stream.result?.is_error || !stream.result || stream.result.subtype !== 'success') {
    throw new DispatchStop('failure', `the builder's turn failed (exit ${result.code}${stream.result?.subtype ? `, ${stream.result.subtype}` : ', no result'}). No retry.`, { last: lastMessage(stream) });
  }
  const last = lastMessage(stream);
  const denials = Array.isArray(stream.result?.permission_denials) ? stream.result.permission_denials : [];
  // Refusals the floor deny list covers are a step out of bounds in every
  // dispatched turn, a close go's included (D-425 items 5 and 6).
  const outOfBounds = denials.filter((denial) => denialMatchesDenyList(denial, DISPATCH_FLOOR_DENY_LIST));
  const floorReason = () => `the builder's turn tried ${outOfBounds.length === 1 ? 'a step' : `${outOfBounds.length} steps`} outside its bounds, refused by the floor deny list (first: ${describeDenial(outOfBounds[0])})`;

  // The close go: its turn may close the lane, and the run then ends.
  const open = await laneIsOpen(rootDir, laneId);
  if (go.kind === 'close') {
    if (!open) {
      const closed = await readClosedMark(rootDir, laneId);
      const where = closed?.note ? `; its note is ${closed.note}` : '';
      if (outOfBounds.length > 0) {
        return { stop: new DispatchStop('refusal', `lane ${laneId} closed in the close go's turn${where}, but ${floorReason()}.`, { closed, last, denials }) };
      }
      return { stop: new DispatchStop('closed', `lane ${laneId} closed in the close go's turn${where}.`, { closed, last }), reported: denials };
    }
    if (outOfBounds.length > 0) throw new DispatchStop('refusal', `${floorReason()}, and lane ${laneId} is still open.`, { last, denials });
    return { stop: new DispatchStop('builder-question', `the close go's turn ended with lane ${laneId} still open.`, { last, denials }) };
  }
  if (!open) {
    const lanesAfter = await activeLaneIds(rootDir);
    const opened = lanesAfter.filter((id) => !lanesBefore.includes(id));
    throw new DispatchStop('lane', `${first ? 'the first turn' : 'the turn'} ended with lane ${laneId} not open${opened.length > 0 ? `; it opened ${opened.join(', ')} instead` : ''}.`, { last, denials }); // D-425 item 3
  }
  const mark = await readReadyMark(laneDir).catch(() => null);
  const markConversation = mark?.builder?.tool === 'claude-code' ? mark.builder.conversation_id ?? null : null;
  const newMark = Boolean(mark) && (!markBefore || mark.marked_at !== markBefore.marked_at || mark.round_id !== markBefore.round_id);
  if (newMark && markConversation !== conversationId) {
    throw new DispatchStop('conversation', `the ready-for-review mark (round ${shortRound(mark.round_id)}) names ${markConversation ? `conversation ${markConversation}` : 'no conversation (it was made from a shell)'}, not this run's builder conversation ${conversationId}.`, { last, denials }); // D-425 item 3
  }

  // Refusals (D-425 item 6): one the floor deny list covers stops the run;
  // any other, in a turn that finished with its response and a new mark, is
  // reported and the run goes on; in a turn that didn't, it stops the run.
  if (outOfBounds.length > 0) {
    throw new DispatchStop('refusal', `${floorReason()}.`, { last, denials });
  }
  const waitingAfter = await waitingFindings(rootDir, laneId);
  const finished = newMark && waitingAfter.length === 0 && waitingBefore.every((id) => !waitingAfter.includes(id));
  if (denials.length > 0 && !finished) {
    throw new DispatchStop('refusal', `the builder's turn was refused ${denials.length} action${denials.length === 1 ? '' : 's'} and ended without a new ready-for-review mark (first: ${describeDenial(denials[0])}).`, { last, denials });
  }
  if (newMark && go.options.reviewer) {
    return { relay: true, mark, reported: denials };
  }
  if (newMark) {
    return { stop: new DispatchStop('ready', `the builder marked round ${shortRound(mark.round_id)} ready for review, and the go named no reviewer.`, { last }), reported: denials };
  }
  return { stop: new DispatchStop('builder-question', `the builder's turn ended without a new ready-for-review mark${waitingAfter.length > 0 ? `; ${waitingAfter.join(', ')} still ${waitingAfter.length === 1 ? 'waits' : 'wait'} for the builder` : ''}.`, { last }), reported: denials };
}

async function waitingFindings(rootDir, laneId) {
  const wip = await readWip(rootDir, laneId);
  if (wip === null) return [];
  try {
    return findingsWaitingForBuilder(wip).waiting;
  } catch {
    return [];
  }
}

/**
 * The relay's loop after a turn that marked a round (D-425 item 8): in this
 * process, as the holder of the run's locks (the dispatch lock, the
 * conversation lock, and the lane's relay.lock, taken here if the first turn
 * just opened the lane), with the go's reviewer, model, mode, and ceiling.
 * The go stands for the conversation-closed confirmation.
 */
async function relayAfterTurn(ctx, outcome) {
  const { rootDir, laneId, go } = ctx;
  if (!ctx.locks.lane) {
    try {
      ctx.locks.lane = await acquireLaneLock({ laneDir: laneDirOf(rootDir, laneId), laneId, runId: ctx.runId, token: ctx.token, table: ctx.table, rootDir });
    } catch (error) {
      throw new DispatchStop('refused', `lane ${laneId}'s relay lock couldn't be taken after the builder opened it: ${error.message}`);
    }
  }
  await ctx.save({ step: 'relay' });
  const reported = [];
  const { runReviewRelay } = await import('./review-relay.js');
  const result = await runReviewRelay({
    rootDir,
    sessionId: laneId,
    cwd: ctx.toolingRoot,
    reviewer: go.options.reviewer,
    reviewerModel: go.options.reviewer_model ?? undefined,
    reviewerEffort: go.options.reviewer_effort ?? undefined,
    builderMode: go.options.mode,
    reviewerTimeout: go.options.reviewer_timeout_minutes ?? undefined,
    builderTimeout: go.options.relay_builder_timeout_minutes ?? undefined,
    conversationClosed: true,
  }, {
    io: { stdout: process.stdout, stderr: process.stderr },
    env: ctx.env,
    platform: 'darwin',
    table: ctx.table,
    userInfo: ctx.userInfo,
    confirm: null,
    dispatch: {
      runId: ctx.runId,
      goId: go.id,
      conversationId: ctx.conversationId,
      mode: go.options.mode,
      builderEffort: go.options.builder_effort ?? null,
      ceiling: go.ceiling,
      // A past-cap go: the relay runs the one pass its ceiling names (D-429 item 5).
      pastCap: Boolean(go.options.past_cap),
      laneLock: ctx.locks.lane,
      conversationLock: ctx.locks.conversation,
      // The relay's stops name the run's recovery: a terminal relay's own
      // --recover refuses while this run is unended (REL5 pass 1, R1.2).
      recoverCommand: ctx.commands.recover(),
      report: (denials) => reported.push(...denials),
    },
  });
  const details = result.details ?? {};
  return new DispatchStop(result.kind, `the relay stopped: ${result.reason}`, { last: details.last ?? '', denials: details.denials ?? [], reported: [...(outcome.reported ?? []), ...reported] });
}

/** Whether processes outside a turn's ended group show it isn't over, or only may not be (D-426, REL5 pass 1, R1.1). */
function outsideOver(outside) {
  return outside.verified.length > 0 ? 'isn\'t over' : 'may not be over';
}
