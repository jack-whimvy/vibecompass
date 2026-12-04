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
  assert.match(stderr, /Waiting for 1 process the tests left \(\d+\) to end, with no limit inside a builder turn\./);
  const childPid = Number(await readFile(pidFile, 'utf8'));
  assert.doesNotThrow(() => process.kill(childPid, 0), 'the leftover child is still running');
  // The dispatch's own lookup for the turn's processes outside its group finds the waiting runner.
  const found = await markedProcessesLeft(createProcessTable(), MARKER, 'VIBECOMPASS_DISPATCH_TURN');
  assert.ok(found?.processes.some((row) => Number(row.pid) === runner.pid), `the runner (${runner.pid}) carries the turn's marker while the child runs`);
  assert.equal(await exited, 0, stderr);
  assert.ok(Date.now() - started >= lifetime - 500, 'the runner ended only after the child');
  assert.throws(() => process.kill(childPid, 0), 'the child has ended');
});

test('inside a builder turn the runner outlasts its limit and a SIGTERM while a test\'s child runs, so the dispatch finds the turn until the child ends; outside one, the limit fails the run (pass 3, R1.1)', async (t) => {
  const { spawn } = await import('node:child_process');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const os = await import('node:os');
  const path = await import('node:path');
  const { createProcessTable, markedProcessesLeft } = await import('../relay-state.js');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vibecompass-runner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const runWith = (env, pidFile, lifetime) => {
    const runner = spawn(process.execPath, [RUNNER, LEFTOVER_PROBE], { env: { ...env, LEFTOVER_PROBE_PID_FILE: pidFile, LEFTOVER_PROBE_MS: String(lifetime), VIBECOMPASS_TEST_LEFTOVER_WAIT_MS: '300' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = { stderr: '' };
    runner.stderr.on('data', (chunk) => { out.stderr += chunk; });
    runner.stdout.resume();
    const exited = new Promise((resolve) => runner.on('exit', (code) => resolve(code)));
    return { runner, out, exited };
  };
  const waitFor = async (out, pattern) => {
    for (let index = 0; index < 200 && !pattern.test(out.stderr); index += 1) await sleep(50);
    assert.match(out.stderr, pattern);
  };

  // Inside a turn: past the 300 ms limit, and after a SIGTERM, the runner still runs and carries the marker.
  const inPid = path.join(dir, 'in.pid');
  const inside = runWith(TURN_ENV, inPid, 5000);
  await waitFor(inside.out, /Waiting for 1 process the tests left/);
  const child = Number(await readFile(inPid, 'utf8'));
  await sleep(800);
  inside.runner.kill('SIGTERM');
  await waitFor(inside.out, /SIGTERM: the runner ends once the processes the tests left have ended/);
  await sleep(300);
  assert.doesNotThrow(() => process.kill(child, 0), 'the child still runs');
  const found = await markedProcessesLeft(createProcessTable(), MARKER, 'VIBECOMPASS_DISPATCH_TURN');
  assert.ok(found?.processes.some((row) => Number(row.pid) === inside.runner.pid), 'past its limit and after SIGTERM, the runner still carries the turn\'s marker');
  assert.equal(await inside.exited, 143, 'it ends with the held signal once the child has ended');
  assert.throws(() => process.kill(child, 0), 'the child had ended first');

  // Outside a turn: the limit fails the run and names the process.
  const outPid = path.join(dir, 'out.pid');
  const outside = runWith(withoutTurnMarkers({ ...TURN_ENV, VIBECOMPASS_RELAY_TURN_ID: '' }), outPid, 5000);
  const code = await outside.exited;
  const leftover = Number(await readFile(outPid, 'utf8'));
  t.after(() => { try { process.kill(leftover); } catch {} });
  assert.equal(code, 1, outside.out.stderr);
  assert.match(outside.out.stderr, new RegExp(`The tests left 1 process running past 0 s: ${leftover}\\.`));
});

test('through the runner, a test sees no marker while the process table still finds it and its parent by the marker; node --test alone passes the marker to the code', () => {
  const run = spawnSync(process.execPath, [RUNNER, PROBE], { env: TURN_ENV, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const direct = spawnSync(process.execPath, ['--test', PROBE], { env: TURN_ENV, encoding: 'utf8' });
  assert.notEqual(direct.status, 0, 'the probe sees the marker in process.env when nothing drops it');
  const stripped = spawnSync(process.execPath, ['--test', PROBE], { env: withoutTurnMarkers(TURN_ENV), encoding: 'utf8' });
  assert.notEqual(stripped.status, 0, 'with the marker removed from the environment itself, the process table can\'t find the suite');
});
