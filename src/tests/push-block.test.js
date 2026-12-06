import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PUSH_REWRITE_BASE, PUSH_REWRITE_PREFIXES, builderTurnEnv } from '../relay-adapters.js';
import { SUITE_MARKER, testArguments } from './run-tests.js';

// A relayed builder turn's environment rewrites every push URL, so no push
// leaves the turn (`builderTurnEnv`). The suite must still pass there: a
// builder answering a review runs it. The tests whose setups used to push to
// local bare repositories, and the test that read the turn's rewrites as the
// only ones, run here once more under the exact environment `builderTurnEnv`
// builds, with nothing removed from it, so a setup that pushes again fails
// here in an ordinary shell too.

const START_POINT = fileURLToPath(new URL('./lane-start-point.test.js', import.meta.url));
const RELAY = fileURLToPath(new URL('./review-relay.test.js', import.meta.url));
const SUITE_PROBE = fileURLToPath(new URL('./fixtures/suite-marker-probe.js', import.meta.url));
const RELAY_LOOP_TEST = 'the loop: a pass, the builder\'s fixed turn, and a resumed reviewer thread until a clean pass';
// Each nested run is bounded; a `node --test` ended at the bound leaves its
// workers carrying this suite's marker, where the suite's runner finds them.
const NESTED_BOUND_MS = 540_000;

function hasGit() {
  return spawnSync('git', ['--version']).status === 0;
}

/** The environment a relayed builder turn's commands run in, built over this process's own. */
async function relayedTurnEnv(t) {
  const ghConfigDir = await mkdtemp(path.join(os.tmpdir(), 'vibecompass-push-block-'));
  t.after(() => rm(ghConfigDir, { recursive: true, force: true }));
  const env = builderTurnEnv(process.env, { ghConfigDir, relayToken: 'push-block-test' });
  // A `node --test` started from inside a test reports to this one instead
  // of exiting with its own status; the runs below are top-level runs.
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/**
 * Runs test files in `env` as the suite's runner runs them (its preload, then
 * `node --test`), with TAP output, and returns the counts. No second runner
 * is started: a runner gives its tests a suite marker of its own, and the
 * processes those tests start would then carry a marker this suite's runner
 * doesn't look for, so inside a builder turn a process a nested test left
 * running could outlive the turn unseen. Started this way, every nested
 * process keeps this suite's marker, and the suite's runner waits for it as
 * for any process a test starts (pass 1, R1.2).
 */
function runNested(env, args) {
  const run = spawnSync(process.execPath, testArguments(['--test-reporter=tap', ...args], []), { env, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: NESTED_BOUND_MS, killSignal: 'SIGKILL' });
  const out = run.stdout ?? '';
  const count = (name) => Number(new RegExp(`^# ${name} (\\d+)$`, 'm').exec(out)?.[1] ?? NaN);
  return { status: run.status, signal: run.signal, out, err: run.stderr ?? '', tests: count('tests'), pass: count('pass'), fail: count('fail'), skipped: count('skipped'), cancelled: count('cancelled') };
}

function tail(result) {
  return `${result.signal ? `ended by ${result.signal}\n` : ''}${result.out.slice(-4000)}${result.err.slice(-2000)}`;
}

test('the push block is in the environment these runs get: a push to a local bare repository fails there', async (t) => {
  if (!hasGit()) {
    t.skip('git is required.');
    return;
  }
  const env = await relayedTurnEnv(t);
  const inherited = Number.parseInt(process.env.GIT_CONFIG_COUNT ?? '0', 10) || 0;
  assert.equal(env.GIT_CONFIG_COUNT, String(inherited + PUSH_REWRITE_PREFIXES.length));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vibecompass-push-block-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (cwd, args) => spawnSync('git', args, { cwd, env, encoding: 'utf8' });
  assert.equal(git(dir, ['init', '-q', '--bare', 'origin.git']).status, 0);
  assert.equal(git(dir, ['clone', '-q', path.join(dir, 'origin.git'), 'seed']).status, 0);
  const seed = path.join(dir, 'seed');
  assert.equal(git(seed, ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'base']).status, 0);
  const push = git(seed, ['push', '-q', 'origin', 'HEAD:refs/heads/main']);
  assert.notEqual(push.status, 0, 'the block stops an ordinary push');
  assert.match(push.stderr, new RegExp(`remote-${PUSH_REWRITE_BASE.replace(/:+$/, '')}`));
  assert.equal(git(path.join(dir, 'origin.git'), ['for-each-ref']).stdout, '', 'nothing reached the bare repository');
});

test('a nested run keeps this suite\'s marker, so the suite\'s runner still waits for what a nested test leaves running', async (t) => {
  const env = await relayedTurnEnv(t);
  assert.equal(env[SUITE_MARKER], process.env[SUITE_MARKER], 'the relayed turn\'s environment leaves the suite marker as it is');
  const result = runNested({ ...env, EXPECTED_TEST_SUITE: process.env[SUITE_MARKER] ?? '' }, [SUITE_PROBE]);
  assert.equal(result.status, 0, tail(result));
  assert.equal(result.fail, 0, tail(result));
  assert.equal(result.pass, 1, tail(result));
});

test('start-session\'s upstream tests pass under a relayed builder turn\'s environment, where no setup can push', { timeout: 600_000 }, async (t) => {
  if (!hasGit()) {
    t.skip('git is required.');
    return;
  }
  const result = runNested(await relayedTurnEnv(t), [START_POINT]);
  assert.equal(result.status, 0, tail(result));
  assert.equal(result.fail, 0, tail(result));
  assert.equal(result.cancelled, 0, tail(result));
  assert.ok(result.tests >= 18, `expected the file's tests to run, got ${result.tests}`);
  // A test may skip itself for a reason of its own (two SSH cases need
  // perl); none may fail, and the rest pass (pass 1, R1.6).
  assert.equal(result.pass + result.skipped, result.tests, tail(result));
  assert.ok(result.pass >= 16, `expected the tests that need no perl to pass, got ${result.pass}`);
});

test('the relay loop test passes under a relayed builder turn\'s environment, where the relay under test adds its rewrites to the turn\'s own', { timeout: 600_000 }, async (t) => {
  const name = RELAY_LOOP_TEST.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const result = runNested(await relayedTurnEnv(t), [`--test-name-pattern=^${name}$`, RELAY]);
  assert.equal(result.status, 0, tail(result));
  assert.equal(result.fail, 0, tail(result));
  assert.match(result.out, new RegExp(`^ok \\d+ - ${name}$`, 'm'), 'the loop test itself ran and passed');
});
