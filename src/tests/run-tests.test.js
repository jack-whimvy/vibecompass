import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { DROP_MARKERS_MODULE, TURN_MARKERS, testArguments, withoutTurnMarkers } from './run-tests.js';

// PM14: `npm test` inside a dispatched or relayed builder turn runs the code
// under test without the turn's markers, while the suite's processes still
// show the dispatched turn's marker to the process table (pass 1, R1.1).

const RUNNER = fileURLToPath(new URL('./run-tests.js', import.meta.url));
const PROBE = fileURLToPath(new URL('./fixtures/marker-probe.js', import.meta.url));
const LEFTOVER_PROBE = fileURLToPath(new URL('./fixtures/leftover-probe.js', import.meta.url));
const MARKER = `${randomBytes(6).toString('hex')}/${randomBytes(6).toString('hex')}`;
const TURN_ENV = { ...process.env, VIBECOMPASS_DISPATCH_TURN: MARKER, MARKER_PROBE_VALUE: MARKER, VIBECOMPASS_RELAY_TURN: 'token', VIBECOMPASS_RELAY_TURN_ID: 'kept', VIBECOMPASS_LANE_ID: 'kept' };
// A `node --test` started from inside a test reports to this one instead of
// exiting with its own status; the spawned runs are top-level runs.
delete TURN_ENV.NODE_TEST_CONTEXT;

test('the runner preloads the module that drops the markers, and passes the environment through', () => {
  assert.deepEqual([...TURN_MARKERS], ['VIBECOMPASS_DISPATCH_TURN', 'VIBECOMPASS_RELAY_TURN']);
  assert.deepEqual(testArguments(['--test-reporter=tap'], ['a.test.js']).slice(0, 2), ['--import', new URL(`file://${DROP_MARKERS_MODULE}`).href]);
  assert.deepEqual(testArguments(['--test-reporter=tap'], ['a.test.js']).slice(2), ['--test', '--test-reporter=tap', 'a.test.js']);
  const env = withoutTurnMarkers(TURN_ENV);
  assert.equal(env.VIBECOMPASS_DISPATCH_TURN, undefined);
  assert.equal(env.VIBECOMPASS_RELAY_TURN, undefined);
  assert.equal(env.VIBECOMPASS_RELAY_TURN_ID, 'kept');
});

test('a child a test leaves behind keeps the turn findable after its worker exits: the runner waits for it carrying the turn\'s marker, then ends (pass 2, R1.1)', async (t) => {
  const { spawn } = await import('node:child_process');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createProcessTable, markedProcessesLeft } = await import('../relay-state.js');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vibecompass-runner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pidFile = path.join(dir, 'child.pid');
  const lifetime = 4000;
  const started = Date.now();
  const runner = spawn(process.execPath, [RUNNER, LEFTOVER_PROBE], { env: { ...TURN_ENV, LEFTOVER_PROBE_PID_FILE: pidFile, LEFTOVER_PROBE_MS: String(lifetime) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  runner.stderr.on('data', (chunk) => { stderr += chunk; });
  runner.stdout.resume();
  const exited = new Promise((resolve) => runner.on('exit', (code) => resolve(code)));
  // The worker has exited once the runner says it is waiting for what the tests left.
  for (let index = 0; index < 200 && !/Waiting for 1 process the tests left/.test(stderr); index += 1) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.match(stderr, /Waiting for 1 process the tests left \(\d+\) to end, up to 120 s\./);
  const childPid = Number(await readFile(pidFile, 'utf8'));
  assert.doesNotThrow(() => process.kill(childPid, 0), 'the leftover child is still running');
  // The dispatch's own lookup for the turn's processes outside its group finds the waiting runner.
  const found = await markedProcessesLeft(createProcessTable(), MARKER, 'VIBECOMPASS_DISPATCH_TURN');
  assert.ok(found?.processes.some((row) => Number(row.pid) === runner.pid), `the runner (${runner.pid}) carries the turn's marker while the child runs`);
  assert.equal(await exited, 0, stderr);
  assert.ok(Date.now() - started >= lifetime - 500, 'the runner ended only after the child');
  assert.throws(() => process.kill(childPid, 0), 'the child has ended');
});

test('through the runner, a test sees no marker while the process table still finds it and its parent by the marker; node --test alone passes the marker to the code', () => {
  const run = spawnSync(process.execPath, [RUNNER, PROBE], { env: TURN_ENV, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const direct = spawnSync(process.execPath, ['--test', PROBE], { env: TURN_ENV, encoding: 'utf8' });
  assert.notEqual(direct.status, 0, 'the probe sees the marker in process.env when nothing drops it');
  const stripped = spawnSync(process.execPath, ['--test', PROBE], { env: withoutTurnMarkers(TURN_ENV), encoding: 'utf8' });
  assert.notEqual(stripped.status, 0, 'with the marker removed from the environment itself, the process table can\'t find the suite');
});
