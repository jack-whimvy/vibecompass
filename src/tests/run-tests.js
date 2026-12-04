// `npm test`: the package's tests, run as an ordinary shell would run them.
// A dispatched builder turn carries VIBECOMPASS_DISPATCH_TURN and a relayed
// one VIBECOMPASS_RELAY_TURN, and under either the package's close, relay,
// go, and hosted commands refuse by design, so a suite started inside such a
// turn ran those commands' tests into the refusal.
//
// The runner keeps both markers in the suite's process environment, so the
// runner, `node --test`, and every test worker still show the turn's marker
// to the process table, where the dispatch finds a turn's processes outside
// its group (pass 1, R1.1). A preloaded module deletes the markers from
// `process.env` inside each of those processes, so the package code under
// test, and any process a test starts, runs without them.
//
// A process a test starts inherits instead the suite's own marker,
// VIBECOMPASS_TEST_SUITE, which the preload leaves alone. Once `node --test`
// exits, the runner waits while any process still carries it, up to a
// limit, and fails the run if one outlives that: while it waits, the runner
// itself still carries the turn's marker, so the dispatch keeps the turn
// unfinished while a test's leftover process runs (pass 2, R1.1).
// Arguments go to `node --test`; with no test file named, every
// src/tests/*.test.js runs.
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createProcessTable, markedProcessesLeft } from '../relay-state.js';

export const TURN_MARKERS = Object.freeze(['VIBECOMPASS_DISPATCH_TURN', 'VIBECOMPASS_RELAY_TURN']);
export const SUITE_MARKER = 'VIBECOMPASS_TEST_SUITE';
/** How long the runner waits for processes the tests left before it fails the run. */
export const LEFTOVER_WAIT_MS = 120_000;

/** The module each test process loads first: it drops the turn markers from its own `process.env`. */
export const DROP_MARKERS_MODULE = fileURLToPath(new URL('./drop-turn-markers.js', import.meta.url));

/** An environment without a builder turn's markers. */
export function withoutTurnMarkers(env = process.env) {
  const clean = { ...env };
  for (const name of TURN_MARKERS) delete clean[name];
  return clean;
}

/** The `node` arguments the runner uses: the preload, then `--test` with the given arguments. */
export function testArguments(args, files) {
  return ['--import', pathToFileURL(DROP_MARKERS_MODULE).href, '--test', ...args, ...files];
}

/**
 * Waits while any process carries the suite's marker, up to `waitMs`.
 * Returns null once none is left, the processes still left at the limit, or
 * `{ unreadable: true, reason }` when the process table can't be read.
 */
export async function waitForSuiteProcesses(suiteId, { table = createProcessTable(), waitMs = LEFTOVER_WAIT_MS, pollMs = 250, onWait = () => {} } = {}) {
  const deadline = Date.now() + waitMs;
  let announced = false;
  for (;;) {
    const found = await markedProcessesLeft(table, suiteId, SUITE_MARKER);
    if (!found) return null;
    if (found.unreadable) return { unreadable: true, reason: found.reason };
    if (!announced) {
      onWait(found);
      announced = true;
    }
    if (Date.now() >= deadline) return found;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const args = process.argv.slice(2);
  const files = args.some((arg) => /\.[cm]?js$/.test(arg))
    ? []
    : readdirSync(here).filter((name) => name.endsWith('.test.js')).sort().map((name) => path.join(here, name));
  const suiteId = randomBytes(8).toString('hex');
  // The environment passes through whole, with the suite's marker added: the
  // turn's markers stay visible to the process table, and the preload hides
  // them from the code under test.
  const result = spawnSync(process.execPath, testArguments(args, files), { stdio: 'inherit', env: { ...process.env, [SUITE_MARKER]: suiteId } });
  const waitMs = Number(process.env.VIBECOMPASS_TEST_LEFTOVER_WAIT_MS) || LEFTOVER_WAIT_MS;
  const left = await waitForSuiteProcesses(suiteId, {
    waitMs,
    onWait: (found) => process.stderr.write(`Waiting for ${found.processes.length} process${found.processes.length === 1 ? '' : 'es'} the tests left (${found.processes.map((row) => row.pid).join(', ')}) to end, up to ${Math.round(waitMs / 1000)} s.\n`),
  });
  if (left?.unreadable) {
    process.stderr.write(`The processes the tests left couldn't be looked for: ${left.reason}.\n`);
  } else if (left) {
    process.stderr.write(`The tests left ${left.processes.length} process${left.processes.length === 1 ? '' : 'es'} running past ${Math.round(waitMs / 1000)} s: ${left.processes.map((row) => row.pid).join(', ')}. Stop ${left.processes.length === 1 ? 'it' : 'them'}, and fix the test that started ${left.processes.length === 1 ? 'it' : 'them'}.\n`);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}
