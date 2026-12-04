// `npm test`: the package's tests, run as an ordinary shell would run them.
// A dispatched builder turn carries VIBECOMPASS_DISPATCH_TURN and a relayed
// one VIBECOMPASS_RELAY_TURN, and under either the package's close, relay,
// go, and hosted commands refuse by design, so a suite started inside such a
// turn ran those commands' tests into the refusal. The runner drops the two
// markers for the test process only; the turn's own processes keep them.
// Arguments go to `node --test`; with no test file named, every
// src/tests/*.test.js runs.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TURN_MARKERS = Object.freeze(['VIBECOMPASS_DISPATCH_TURN', 'VIBECOMPASS_RELAY_TURN']);

/** The environment the tests run in: the caller's, without a builder turn's markers. */
export function testEnvironment(env = process.env) {
  const clean = { ...env };
  for (const name of TURN_MARKERS) delete clean[name];
  return clean;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const args = process.argv.slice(2);
  const files = args.some((arg) => /\.[cm]?js$/.test(arg))
    ? []
    : readdirSync(here).filter((name) => name.endsWith('.test.js')).sort().map((name) => path.join(here, name));
  const result = spawnSync(process.execPath, ['--test', ...args, ...files], { stdio: 'inherit', env: testEnvironment() });
  process.exit(result.status ?? 1);
}
