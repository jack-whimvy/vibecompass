import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { TURN_MARKERS, testEnvironment } from './run-tests.js';

// PM14: `npm test` inside a dispatched or relayed builder turn runs the
// suite as an ordinary shell would, without the turn's markers.

const RUNNER = fileURLToPath(new URL('./run-tests.js', import.meta.url));
const PROBE = fileURLToPath(new URL('./fixtures/marker-probe.js', import.meta.url));
const TURN_ENV = { ...process.env, VIBECOMPASS_DISPATCH_TURN: 'aaaaaaaaaaaa/bbbbbbbbbbbb', VIBECOMPASS_RELAY_TURN: 'token', VIBECOMPASS_RELAY_TURN_ID: 'kept', VIBECOMPASS_LANE_ID: 'kept' };
// A `node --test` started from inside a test reports to this one instead of
// exiting with its own status; the spawned runs are top-level runs.
delete TURN_ENV.NODE_TEST_CONTEXT;

test('the test environment drops a builder turn\'s markers and keeps everything else', () => {
  assert.deepEqual([...TURN_MARKERS], ['VIBECOMPASS_DISPATCH_TURN', 'VIBECOMPASS_RELAY_TURN']);
  const env = testEnvironment(TURN_ENV);
  assert.equal(env.VIBECOMPASS_DISPATCH_TURN, undefined);
  assert.equal(env.VIBECOMPASS_RELAY_TURN, undefined);
  assert.equal(env.VIBECOMPASS_RELAY_TURN_ID, 'kept');
  assert.equal(env.VIBECOMPASS_LANE_ID, 'kept');
  assert.equal(env.PATH, process.env.PATH);
});

test('the runner runs a named test file without the markers; node --test alone would pass them on', () => {
  const run = spawnSync(process.execPath, [RUNNER, PROBE], { env: TURN_ENV, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const direct = spawnSync(process.execPath, ['--test', PROBE], { env: TURN_ENV, encoding: 'utf8' });
  assert.notEqual(direct.status, 0, 'the probe sees the markers when nothing drops them');
});
