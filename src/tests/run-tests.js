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
// Arguments go to `node --test`; with no test file named, every
// src/tests/*.test.js runs.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const TURN_MARKERS = Object.freeze(['VIBECOMPASS_DISPATCH_TURN', 'VIBECOMPASS_RELAY_TURN']);

/** The module each test process loads first: it drops the markers from its own `process.env`. */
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

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const args = process.argv.slice(2);
  const files = args.some((arg) => /\.[cm]?js$/.test(arg))
    ? []
    : readdirSync(here).filter((name) => name.endsWith('.test.js')).sort().map((name) => path.join(here, name));
  // The environment passes through whole: the markers stay visible to the
  // process table, and the preload hides them from the code under test.
  const result = spawnSync(process.execPath, testArguments(args, files), { stdio: 'inherit', env: process.env });
  process.exit(result.status ?? 1);
}
