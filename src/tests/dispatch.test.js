import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../cli.js';
import { readDispatchRecord, readRunHistory, renderGoLines, saveDispatchRecord } from '../dispatch-state.js';
import { runDispatchGo, runDispatchedRun, stopCommands } from '../dispatch.js';
import { PAST_CAP_FRAME_LINE, cliSpelling, matchesDenyRule } from '../relay-adapters.js';
import { CLI_PATH, captureIo, createWorkspace, installStandins } from './fixtures/relay-fixtures.js';

// D-424 item 10 and D-425 item 14: the dispatch's tests, with scripted
// stand-ins for Claude Code and Codex. Each go runs a real detached run; the
// wait reads its stop.

const PM_CONVERSATION = 'aa11bb22-3333-4444-8555-666677778888';
const PROMPT = 'start session\n\nBuild the thing in lane disp-lane.\n';

function digestOf(text) {
  return createHash('sha256').update(text).digest('hex');
}

function startLane(ws, laneId) {
  return { type: 'run', command: 'node', args: [CLI_PATH, 'start-session', '--root', ws.rootDir, '--id', laneId, '--working-on', `Work in ${laneId}.`, '--no-brief'], cwd: ws.tempDir };
}

function markReady(conversationId) {
  return { type: 'mark-ready', paths: ['app:src/index.js'], ...(conversationId !== undefined ? { conversationId } : {}) };
}

async function setup(t, { claude = {}, codex = {}, laneId = 'disp-lane', review = ['check: block'] } = {}) {
  const ws = await createWorkspace(t, { review, prefix: 'vibecompass-dispatch-' });
  const lane = { laneId, laneDir: path.join(ws.rootDir, 'sessions', 'active', laneId) };
  const standin = await installStandins(t, ws, lane, { codex: { version: '0.171.0', reviewTurns: [], ...codex }, claude: { version: '2.1.330', ...claude } });
  const home = path.join(ws.tempDir, 'home');
  const promptPath = path.join(ws.tempDir, 'prompt.md');
  await writeFile(promptPath, PROMPT, 'utf8');
  const cli = async (args, { env = standin.env, runtime = {} } = {}) => {
    const capture = captureIo();
    let code;
    let error = null;
    try {
      code = await runCli(args, capture.io, { cwd: ws.tempDir, env, platform: 'darwin', userInfo: { homedir: home }, dispatchPollMs: 50, ...runtime });
    } catch (caught) {
      error = caught;
      code = null;
    }
    return { code, error, out: capture.stdout(), err: capture.stderr() };
  };
  const start = (extra = [], options = {}) => cli(['dispatch', 'start', '--root', ws.rootDir, '--session', laneId, '--prompt', promptPath, '--sha256', digestOf(PROMPT), ...extra], options);
  const answer = (text, extra = [], options = {}) => cli(['dispatch', 'answer', '--root', ws.rootDir, '--session', laneId, '--text', text, ...extra], options);
  const wait = (runId) => cli(['dispatch', 'wait', runId, '--root', ws.rootDir]);
  const runIdOf = (result) => {
    assert.equal(result.error, null, result.error?.message);
    const match = /Dispatched run ([0-9a-f]{12}) on lane/.exec(result.out);
    assert.ok(match, result.out + result.err);
    return match[1];
  };
  const record = () => readDispatchRecord(ws.rootDir, laneId);
  return { ws, lane, laneId, standin, home, promptPath, cli, start, answer, wait, runIdOf, record };
}

/**
 * Waits until the stand-in has `count` calls of `kind`, the last with its
 * prompt read. A runner or relay killed before a turn's prompt reaches its
 * stdin closes it empty, and the turn ends with no model turn, as the tools
 * do, which recovery rightly settles: a test of a turn still running kills
 * only after this.
 */
async function waitForPromptRead(s, kind, count) {
  for (let index = 0; index < 300; index += 1) {
    const calls = (await s.standin.calls()).filter((call) => call.kind === kind);
    if (calls.length >= count && calls[count - 1].prompt) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`the stand-in's ${kind} turn ${count} never read its prompt`);
}

test('a lane start: the go is recorded first, the first turn opens the lane and asks, and a plain answer runs one turn and no relay', async (t) => {
  const s = await setup(t);
  const copy = path.join(s.ws.tempDir, 'record-seen-by-turn.json');
  await s.standin.setScenario({
    codex: { version: '0.171.0', reviewTurns: [] },
    claude: {
      version: '2.1.330',
      builderTurns: [
        { hooksBefore: 3, actions: [{ type: 'run', command: 'cp', args: [path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'record.json'), copy] }, startLane(s.ws, s.laneId)], lastText: 'Which branch should I start from?' },
        { actions: [], lastText: 'Understood; I will start from main.' },
      ],
    },
  });
  const started = await s.start([], { env: { ...s.standin.env, CLAUDE_CODE_SESSION_ID: PM_CONVERSATION, CLAUDECODE: '1', CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/pm.sock', CLAUDE_EFFORT: 'high' } });
  assert.equal(started.code, 0, started.out + started.err);
  const runId = s.runIdOf(started);
  assert.match(started.out, new RegExp(`Wait for its stop \\(read-only; run it in the background\\): ${cliSpelling().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} dispatch wait ${runId} --root `));
  const stopped = await s.wait(runId);
  assert.equal(stopped.code, 0, stopped.out);
  assert.match(stopped.out, /stopped: the builder's turn ended without a new ready-for-review mark\./);
  assert.match(stopped.out, /The builder's last message:\nWhich branch should I start from\?/);
  assert.match(stopped.out, /answer its question, one turn and a stop: `.+ dispatch answer --root .+ --session disp-lane --text '<your answer>'`/);
  assert.doesNotMatch(stopped.out, /--past-cap/, 'a stop below the cap offers no pass past it');

  // The go was on disk before the turn ran, with the conversation it came from.
  const seen = JSON.parse(await readFile(copy, 'utf8'));
  assert.equal(seen.gos.length, 1);
  assert.equal(seen.gos[0].kind, 'lane');
  assert.equal(seen.gos[0].conversation, PM_CONVERSATION);
  assert.equal(seen.gos[0].prompt.sha256, digestOf(PROMPT));
  assert.equal(seen.gos[0].options.mode, 'auto');
  assert.equal(seen.gos[0].ceiling, null);
  assert.equal(seen.runs[0].id, runId);

  const record = await s.record();
  const conversation = record.conversation_id;
  const [first] = (await s.standin.calls()).filter((call) => call.kind === 'builder');
  assert.deepEqual(first.args.slice(0, 11), ['-p', '--session-id', conversation, '--permission-mode', 'auto', '--permission-prompts', 'none', '--output-format', 'stream-json', '--verbose', '--allowedTools']);
  assert.equal(first.prompt, PROMPT, 'the verified prompt bytes on stdin');
  assert.deepEqual(first.env.claudeNames, [], 'no inherited Claude Code variable reaches the builder');
  assert.match(first.env.VIBECOMPASS_DISPATCH_TURN, new RegExp(`^${runId}/[0-9a-f]{12}$`));
  assert.equal(first.cwd, s.ws.tempDir, 'the builder runs from the tooling root');
  assert.ok(first.args.includes('Bash(* dispatch start *)') && first.args.includes('Bash(* review-relay)') && first.args.includes('Bash(npm publish:*)'));
  assert.ok(!first.args.includes('--effort'), 'no level named: no --effort, so the builder follows the owner\'s own settings');

  // A plain answer: one turn resuming the recorded id with the fixed frame, and a stop.
  const answered = await s.answer('Start from main.');
  const answerRun = s.runIdOf(answered);
  const answerStop = await s.wait(answerRun);
  assert.match(answerStop.out, /The builder's last message:\nUnderstood; I will start from main\./);
  const builders = (await s.standin.calls()).filter((call) => call.kind === 'builder');
  assert.equal(builders.length, 2);
  assert.deepEqual(builders[1].args.slice(0, 7), ['-p', '--resume', conversation, '--permission-mode', 'auto', '--permission-prompts', 'none']);
  assert.ok(!builders[1].args.includes('--session-id'));
  assert.equal(builders[1].prompt, 'The owner answers:\n\nStart from main.');
  assert.match(builders[1].env.TMPDIR, /disp-lane$/, 'once the lane exists, its temp dir is the turn\'s TMPDIR');
  assert.equal((await s.standin.calls()).filter((call) => call.kind === 'review').length, 0, 'no relay without a reviewer');
  const after = await s.record();
  assert.equal(after.gos.length, 2);
  assert.equal(after.gos[1].kind, 'answer');
  assert.equal(after.gos[1].conversation, null, 'a go from no Claude Code conversation records none');
  assert.equal(after.gos[1].text.sha256, digestOf('Start from main.'));
  assert.ok(after.runs.every((run) => run.ended && run.stops.length === 1));
  assert.equal((await readRunHistory(s.ws.rootDir)).length, 2);
  assert.equal(existsSync(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'lock.json')), false, 'the run let its lock go');
});

test('a go whose check fails is refused with nothing recorded: a changed prompt, an old or unreadable Claude Code, an open lane', async (t) => {
  const s = await setup(t);
  const nothing = () => assert.equal(existsSync(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId)), false, 'nothing recorded');
  await writeFile(s.promptPath, `${PROMPT}one more line\n`, 'utf8');
  const changed = await s.start();
  assert.match(changed.error?.message ?? '', /dispatch start is refused: .*prompt\.md has SHA-256 [0-9a-f]{64}, not the [0-9a-f]{64} the go names, so it changed after the go was prepared\. Nothing was recorded or started\./);
  nothing();
  await writeFile(s.promptPath, PROMPT, 'utf8');
  await s.standin.setScenario({ claude: { version: '2.1.329' }, codex: { version: '0.171.0' } });
  const old = await s.start();
  assert.match(old.error?.message ?? '', /Claude Code 2\.1\.329 is older than the dispatch's minimum, 2\.1\.330/);
  nothing();
  await s.standin.setScenario({ claude: { version: '2.1.330', versionExit: 2 }, codex: { version: '0.171.0' } });
  const unreadable = await s.start();
  assert.match(unreadable.error?.message ?? '', /Claude Code's version couldn't be read/);
  nothing();
  await s.standin.setScenario({ claude: { version: '2.1.330' }, codex: { version: '0.147.0' } });
  const badReviewer = await s.start(['--reviewer-model', 'gpt-6.2-astra']);
  // D-431 item 2: the refusal names the file that ran.
  assert.match(badReviewer.error?.message ?? '', /Codex 0\.147\.0 at \S+\/standin\/bin\/codex isn't a supported reviewer version/);
  nothing();
  const bypass = await s.start(['--mode', 'bypassPermissions']);
  assert.match(bypass.error?.message ?? '', /--mode bypassPermissions is refused/);
  await s.standin.setScenario({ claude: { version: '2.1.330' }, codex: { version: '0.171.0' } });
  const opened = await s.cli(['start-session', '--root', s.ws.rootDir, '--id', s.laneId, '--working-on', 'by hand', '--no-brief']);
  assert.equal(opened.code, 0, opened.err);
  const open = await s.start();
  assert.match(open.error?.message ?? '', /lane disp-lane is already open/);
  nothing();
  const noConversation = await s.answer('hello');
  assert.match(noConversation.error?.message ?? '', /lane disp-lane has no dispatched builder conversation/);
  nothing();
  assert.equal((await s.standin.calls()).filter((call) => call.kind === 'builder').length, 0, 'no turn ran');
});

test('a prompt replaced after the check: the builder gets the verified bytes', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ sleepMs: 300, actions: [startLane(s.ws, s.laneId)] }] } });
  const started = await s.start();
  const runId = s.runIdOf(started);
  await writeFile(s.promptPath, 'replaced after the go\n', 'utf8');
  await s.wait(runId);
  const [call] = (await s.standin.calls()).filter((item) => item.kind === 'builder');
  assert.equal(call.prompt, PROMPT);
  assert.equal(await readFile(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'runs', runId, 'prompt.txt'), 'utf8'), PROMPT);
});

test('go commands refuse inside a dispatched turn and inside a relayed turn, however spelled', async (t) => {
  const s = await setup(t);
  const tries = [
    ['dispatch', 'start', '--root', s.ws.rootDir, '--session', 'other-lane', '--prompt', s.promptPath, '--sha256', digestOf(PROMPT)],
    ['dispatch', 'answer', '--root', s.ws.rootDir, '--session', s.laneId, '--text', 'go'],
    ['review-relay', '--root', s.ws.rootDir, '--session', s.laneId, '--reviewer-model', 'gpt-6.2-astra'],
  ];
  await s.standin.setScenario({
    codex: { version: '0.171.0' },
    claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId), ...tries.map((args) => ({ type: 'run', command: 'node', args: [CLI_PATH, ...args], cwd: s.ws.tempDir }))] }] },
  });
  const runId = s.runIdOf(await s.start());
  await s.wait(runId);
  const runs = (await s.standin.calls()).filter((call) => call.action === 'run' && call.argv[1] !== 'start-session');
  assert.equal(runs.length, 3);
  assert.match(runs[0].stderr, /dispatch start is refused inside a dispatched builder turn \(VIBECOMPASS_DISPATCH_TURN is set\)/);
  assert.match(runs[1].stderr, /dispatch answer is refused inside a dispatched builder turn/);
  assert.match(runs[2].stderr, /review-relay is refused inside a dispatched builder turn/);
  assert.ok(runs.every((run) => run.status !== 0));
  assert.equal((await s.record()).gos.length, 1, 'no go was recorded from inside the turn');
  for (const args of tries.slice(0, 2)) {
    const relayed = await s.cli(args, { env: { ...s.standin.env, VIBECOMPASS_RELAY_TURN: 'token' } });
    assert.match(relayed.error?.message ?? '', /is refused inside a relayed builder turn \(VIBECOMPASS_RELAY_TURN is set\)/);
  }
});

test('a first turn that opens no lane, or another lane, stops and says what it found', async (t) => {
  const s = await setup(t, { claude: { builderTurns: [{ lastText: 'I need the plan first.' }] } });
  const none = await s.wait(s.runIdOf(await s.start()));
  assert.equal(none.code, 0, 'a recorded stop of any kind exits 0 (D-427 item 6)');
  assert.match(none.out, /stopped: the first turn ended with lane disp-lane not open\./);
  assert.match(none.out, /The builder's last message:\nI need the plan first\./);
  const t2 = await setup(t, { laneId: 'disp-other' });
  await t2.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(t2.ws, 'wrong-lane')] }] } });
  const other = await t2.wait(t2.runIdOf(await t2.start()));
  assert.match(other.out, /the first turn ended with lane disp-other not open; it opened wrong-lane instead\./);
});

test('a mark naming another conversation, and an init with another id or mode, each stop the run', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId), markReady('11111111-2222-4333-8444-555566667777')] }] } });
  const other = await s.wait(s.runIdOf(await s.start()));
  assert.match(other.out, /stopped: the ready-for-review mark \(round [0-9a-f]{12}\) names conversation 11111111-2222-4333-8444-555566667777, not this run's builder conversation/);

  const idCase = await setup(t, { laneId: 'disp-init-id', claude: { builderTurns: [{ initSessionId: '99999999-0000-4000-8000-000000000000' }] } });
  const wrongId = await idCase.wait(idCase.runIdOf(await idCase.start()));
  assert.match(wrongId.out, /stopped: the builder's init names conversation 99999999-0000-4000-8000-000000000000, not /);
  const modeCase = await setup(t, { laneId: 'disp-init-mode', claude: { builderTurns: [{ initMode: 'bypassPermissions' }] } });
  const wrongMode = await modeCase.wait(modeCase.runIdOf(await modeCase.start()));
  assert.match(wrongMode.out, /stopped: the builder ran in permission mode bypassPermissions, not auto/);
});

test('a run outlives the command that started it, and the wait reports it from start to stop and after', async (t) => {
  const s = await setup(t);
  const release = path.join(s.ws.tempDir, 'release');
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ waitFor: release, actions: [startLane(s.ws, s.laneId)], lastText: 'Opened.' }] } });
  const started = await s.start();
  assert.equal(started.code, 0);
  const runId = s.runIdOf(started);
  // The command has returned; the run is still going.
  const live = await s.record();
  const pid = live.runs[0].runner.pid;
  assert.doesNotThrow(() => process.kill(pid, 0), 'the run\'s process is alive after the go returned');
  const waiting = s.wait(runId);
  await new Promise((resolve) => setTimeout(resolve, 300));
  await writeFile(release, 'go', 'utf8');
  const stopped = await waiting;
  assert.match(stopped.out, new RegExp(`^Waiting for run ${runId} on lane disp-lane`));
  assert.match(stopped.out, /The builder's last message:\nOpened\./);
  const again = await s.wait(runId);
  assert.doesNotMatch(again.out, /Waiting for run/, 'a run that ended prints its last stop at once');
  assert.match(again.out, /The builder's last message:\nOpened\./);
});

test('two runs on one lane: the second go is refused while the first runs', async (t) => {
  const s = await setup(t);
  const release = path.join(s.ws.tempDir, 'release');
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)] }, { waitFor: release }] } });
  await s.wait(s.runIdOf(await s.start()));
  const first = s.runIdOf(await s.answer('Carry on.'));
  const second = await s.answer('And this too.');
  assert.match(second.error?.message ?? '', new RegExp(`dispatch answer is refused: a dispatched run is live on lane disp-lane \\(run ${first}\\)\\. One run goes per lane: wait for its stop with \`.+ dispatch wait ${first} --root .+\`\\. Nothing was recorded or started\\.`));
  await writeFile(release, 'go', 'utf8');
  await s.wait(first);
  assert.equal((await s.record()).gos.length, 2, 'the refused go recorded nothing');
});

test('a crash mid-turn is recovered without a signal: reserved while the turn runs, settled once it ends', async (t) => {
  const s = await setup(t);
  const release = path.join(s.ws.tempDir, 'release');
  const done = path.join(s.ws.tempDir, 'turn-finished');
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)] }, { waitFor: release, actions: [{ type: 'touch', path: done }] }] } });
  await s.wait(s.runIdOf(await s.start()));
  const runId = s.runIdOf(await s.answer('Keep going.'));
  let record;
  for (let index = 0; index < 100; index += 1) {
    record = await s.record();
    if (record.runs.at(-1).turn?.pgid) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await waitForPromptRead(s, 'builder', 2);
  process.kill(record.runs.at(-1).runner.pid, 'SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 200));
  const reserved = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal(reserved.code, 1);
  assert.match(reserved.out, new RegExp(`run ${runId} on lane disp-lane stopped without recording its end, and its answer turn is still running .*The lane stays reserved, and nothing sends a signal`));
  const refused = await s.answer('Another go.');
  assert.match(refused.error?.message ?? '', new RegExp(`dispatch answer is refused: run ${runId} on lane disp-lane stopped without recording its end, and its answer turn is still running`));
  await writeFile(release, 'go', 'utf8');
  for (let index = 0; index < 100 && !existsSync(done); index += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(existsSync(done), 'the turn ran to its end: nothing signaled it');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const settled = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal(settled.code, 0, settled.out);
  assert.match(settled.out, new RegExp(`Run ${runId} on lane disp-lane stopped: the run's process stopped during its answer turn, whose process group has ended .*may have run partly`));
  const stop = await s.wait(runId);
  assert.match(stop.out, /Recovery recorded its end/);
  assert.equal((await readRunHistory(s.ws.rootDir, runId)).length, 1);
});

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function untilGone(pid) {
  for (let tries = 0; tries < 200 && isRunning(pid); tries += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(isRunning(pid), false, `process ${pid} ended on its own`);
}

test('a builder command in a process group of its own keeps the turn unfinished after its group ends: the run stops reserved and names it, and recovery waits for it without a signal', async (t) => {
  const s = await setup(t);
  const pidFile = path.join(s.ws.tempDir, 'outside.pid');
  const until = path.join(s.ws.tempDir, 'outside-done');
  t.after(() => writeFile(until, 'x').catch(() => {}));
  // As Claude Code runs a Bash command: its own group, the turn's environment.
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)] }, { outsideChild: { pidFile, until } }] } });
  await s.wait(s.runIdOf(await s.start()));
  const runId = s.runIdOf(await s.answer('Keep going.'));
  const stop = await s.wait(runId);
  const child = Number(await readFile(pidFile, 'utf8'));
  const named = `its process group has ended, but a process outside that group shows its marker \\(VIBECOMPASS_DISPATCH_TURN=${runId}/[0-9a-f]{12}\\) in its environment: ${child} `;
  assert.equal(stop.code, 0, stop.out);
  assert.match(stop.out, new RegExp(`stopped: the builder's turn isn't over: ${named}.*The run sends no signal outside the turn's group\\. The lane and conversation stay reserved; let those processes finish, or stop any you know to be this turn's, then run \`[^\`]* dispatch recover `));
  assert.match(stop.out, /The run's process has exited with a turn unsettled, so the lane stays reserved/);
  assert.equal(isRunning(child), true, 'the command outside the group got no signal');
  const run = (await s.record()).runs.at(-1);
  assert.equal(run.ended, null);
  assert.equal(run.turn.ended, null);

  const reserved = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal(reserved.code, 1);
  assert.match(reserved.out, new RegExp(`run ${runId} on lane disp-lane stopped without recording its end, and its answer turn is still running \\(${named}.*The lane stays reserved, and nothing sends a signal: let those processes finish, or stop any you know to be this turn's, then run`));
  const refused = await s.answer('Another go.');
  assert.match(refused.error?.message ?? '', new RegExp(`dispatch answer is refused: run ${runId} on lane disp-lane stopped without recording its end, and its answer turn is still running \\(${named}`));
  assert.equal(isRunning(child), true);

  await writeFile(until, 'x');
  await untilGone(child);
  const settled = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal(settled.code, 0, settled.out);
  assert.match(settled.out, new RegExp(`Run ${runId} on lane disp-lane stopped: the run stopped with its answer turn unsettled, and that turn's processes have since ended \\(no process is left in the group\\); the turn may have run partly\\. Recovery recorded its end`));
  assert.equal((await readRunHistory(s.ws.rootDir, runId)).length, 1);
});

test('a crash mid-turn whose tool then exits while its command runs in a group of its own: recovery keeps the lane reserved until the command ends, then settles (the live recheck\'s case)', async (t) => {
  const s = await setup(t);
  const pidFile = path.join(s.ws.tempDir, 'outside.pid');
  const until = path.join(s.ws.tempDir, 'outside-done');
  const release = path.join(s.ws.tempDir, 'release');
  t.after(() => writeFile(until, 'x').catch(() => {}));
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)] }, { outsideChild: { pidFile, until }, waitFor: release }] } });
  await s.wait(s.runIdOf(await s.start()));
  const runId = s.runIdOf(await s.answer('Keep going.'));
  let record;
  for (let index = 0; index < 100; index += 1) {
    record = await s.record();
    if (record.runs.at(-1).turn?.pgid) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await waitForPromptRead(s, 'builder', 2);
  const tool = record.runs.at(-1).turn.pid;
  process.kill(record.runs.at(-1).runner.pid, 'SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 200));
  const whileTool = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal(whileTool.code, 1);
  assert.match(whileTool.out, /its answer turn is still running \(the turn's process is still running/);

  // The tool exits; the command it ran in a group of its own goes on.
  await writeFile(release, 'go', 'utf8');
  await untilGone(tool);
  const child = Number(await readFile(pidFile, 'utf8'));
  assert.equal(isRunning(child), true);
  const reserved = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal(reserved.code, 1, reserved.out);
  assert.match(reserved.out, new RegExp(`run ${runId} on lane disp-lane stopped without recording its end, and its answer turn is still running \\(its process group has ended, but a process outside that group shows its marker \\(VIBECOMPASS_DISPATCH_TURN=${runId}/[0-9a-f]{12}\\) in its environment: ${child} .*The lane stays reserved, and nothing sends a signal`));
  const closeArgs = ['close-session', '--root', s.ws.rootDir, '--session', s.laneId, '--title', 'x', '--completed', 'x', '--next-step', 'x', '--architecture-docs', 'not-needed', '--decision-log', 'not-needed', '--session-maintenance', 'not-needed'];
  const close = await s.cli(closeArgs);
  assert.match(close.error?.message ?? '', /close-session is refused/);
  assert.equal(isRunning(child), true, 'nothing signaled the command');

  await writeFile(until, 'x');
  await untilGone(child);
  const settled = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal(settled.code, 0, settled.out);
  assert.match(settled.out, new RegExp(`Run ${runId} on lane disp-lane stopped: the run's process stopped during its answer turn, whose process group has ended \\(no process is left in the group\\); the turn may have run partly`));
});

test('a relay turn inside the run whose command outlives its group: the stop and the wait name the run\'s recovery, which waits for the command without a signal, then settles', async (t) => {
  const s = await setup(t);
  const pidFile = path.join(s.ws.tempDir, 'outside.pid');
  const until = path.join(s.ws.tempDir, 'outside-done');
  t.after(() => writeFile(until, 'x').catch(() => {}));
  await s.standin.setScenario({
    codex: { version: '0.171.0', reviewTurns: [{ outsideChild: { pidFile, until }, answer: { read: 'r', verdicts: [], findings: [], summary: 'Clean.' } }] },
    claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId), setHandoff('Ready.'), markReady()] }] },
  });
  const runId = s.runIdOf(await s.start(['--reviewer-model', 'gpt-6.2-astra']));
  const stop = await s.wait(runId);
  const child = Number(await readFile(pidFile, 'utf8'));
  const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const recover = `dispatch recover --root ${escapeRe(s.ws.rootDir)} --session disp-lane`;
  const named = `its process group has ended, but a process outside that group shows its marker \\(VIBECOMPASS_RELAY_TURN_ID=[0-9a-f]{12}\\) in its environment: ${child} `;
  assert.equal(stop.code, 0, stop.out);
  // The relay's own --recover refuses while this run is unended, so its stop
  // names the run's recovery (REL5 pass 1, R1.2).
  assert.match(stop.out, new RegExp(`stopped: the relay stopped: the reviewer turn for pass 1 isn't over: ${named}.*The relay sends no signal outside the turn's group\\. The lane and conversation stay reserved; let those processes finish, or stop any you know to be this turn's, then run \`[^\`]*${recover}\`\\.`));
  assert.doesNotMatch(stop.out, /review-relay [^`]*--recover/, 'no command the admission would refuse');
  assert.equal(isRunning(child), true, 'the command outside the group got no signal');
  const relayCheck = await s.cli(['review-relay', '--root', s.ws.rootDir, '--session', s.laneId, '--recover']);
  assert.match(relayCheck.error?.message ?? '', new RegExp(`dispatched run ${runId} stopped without recording its end`), 'the relay\'s own recovery refuses here, as the stop says');

  const reserved = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal(reserved.code, 1, reserved.out);
  assert.match(reserved.out, new RegExp(`run ${runId} on lane disp-lane stopped without recording its end, and the relay inside it has its reviewer turn for pass 1 still running \\(${named}.*The lane and its conversation stay reserved, and nothing sends a signal: let those processes finish, or stop any you know to be this turn's, then run \`[^\`]*${recover}\``));
  assert.equal(isRunning(child), true);

  await writeFile(until, 'x');
  await untilGone(child);
  const settled = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal(settled.code, 0, settled.out);
  assert.match(settled.out, new RegExp(`Run ${runId} on lane disp-lane stopped: .*Recovery recorded its end`));
  assert.ok((await s.record()).runs.at(-1).ended, 'the run\'s end is recorded');
});

test('refusals: one the floor deny list covers stops the run; another in a turn that marked is reported and the run goes on', async (t) => {
  const denied = (command) => ({ tool_name: 'Bash', tool_input: { command } });
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)], permissionDenials: [denied('npm publish --otp 123')] }] } });
  const floor = await s.wait(s.runIdOf(await s.start()));
  assert.match(floor.out, /stopped: the builder's turn tried a step outside its bounds, refused by the floor deny list \(first: Bash `npm publish --otp 123`\)/);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [markReady()], permissionDenials: [denied('cd ../app && git log -3')] }] } });
  const reported = await s.wait(s.runIdOf(await s.answer('Mark the round.')));
  assert.match(reported.out, /stopped: the builder marked round [0-9a-f]{12} ready for review, and the go named no reviewer\./);
  assert.match(reported.out, /Refused and reported while the run went on \(1\):\n- Bash `cd \.\.\/app && git log -3`/);
  assert.match(reported.out, /relay the round it marked: `.+ review-relay --root .+ --session disp-lane --reviewer codex --reviewer-model <model> --builder-mode auto --conversation-closed`/);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ permissionDenials: [denied('cd ../app && git log -3')], lastText: 'I could not read the other repository.' }] } });
  const unfinished = await s.wait(s.runIdOf(await s.answer('Read it.')));
  assert.match(unfinished.out, /stopped: the builder's turn was refused 1 action and ended without a new ready-for-review mark/);
});

test('a usage limit stops the run by name', async (t) => {
  const s = await setup(t, { claude: { builderTurns: [{ rateLimitInfo: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1764460800 }, isError: true, exitCode: 1, lastText: 'You’ve hit your session limit · resets 3:45pm' }] } });
  const stop = await s.wait(s.runIdOf(await s.start()));
  assert.equal(stop.code, 0);
  assert.match(stop.out, /stopped: Claude Code reported a usage limit: a rate_limit_event with status rejected \(five_hour\)/);
  assert.match(stop.out, /when the limit resets, continue/);
  assert.equal((await s.record()).runs[0].ended.kind, 'usage-limit');
});

test('the printed ask rules match each go command\'s spellings', async (t) => {
  const s = await setup(t);
  // A fixture home, so the report reads no real settings file (D-431 item 3).
  const env = { ...s.standin.env, HOME: s.home };
  delete env.CLAUDE_CONFIG_DIR;
  const printed = await s.cli(['dispatch', 'ask-rules'], { env });
  assert.equal(printed.code, 0);
  // The JSON block, before the report on which settings files hold the rules (D-431 item 3).
  const jsonStart = printed.out.indexOf('{');
  const rules = JSON.parse(printed.out.slice(jsonStart, printed.out.indexOf('\n}\n', jsonStart) + 2)).permissions.ask;
  // D-427 item 7: running the relay or a go command, not text that names them.
  assert.deepEqual(rules, ['Bash(* review-relay)', 'Bash(* review-relay *)', 'Bash(* dispatch start)', 'Bash(* dispatch start *)', 'Bash(* dispatch answer)', 'Bash(* dispatch answer *)']);
  const matched = (command) => rules.filter((rule) => matchesDenyRule(command, rule));
  const spellings = {
    start: [`vibecompass dispatch start --session x --prompt p --sha256 ${'0'.repeat(64)}`, `${cliSpelling()} dispatch start --root r --session x --prompt p --sha256 h`, `npx @vibecompass/vibecompass dispatch start --session x`, 'npx -y vibecompass@0.20.1 dispatch start --session x', 'CLI=/a/cli.js; node "$CLI" dispatch start --session x', `cd /w && ${cliSpelling()} dispatch start --root r`],
    answer: ['vibecompass dispatch answer --session x --text hi', `${cliSpelling()} dispatch answer --root r --session x --close --text bye`, 'node "/a b/src/cli.js" dispatch answer'],
    relay: ['vibecompass review-relay --session x --reviewer-model m', `${cliSpelling()} review-relay --root r --session x --past-cap`, 'vibecompass review-relay', 'git status && vibecompass review-relay --session x', 'node \'/a b/cli.js\' review-relay --recover'],
  };
  for (const command of spellings.start) assert.ok(matched(command).some((rule) => rule.includes('dispatch start')), command);
  for (const command of spellings.answer) assert.ok(matched(command).some((rule) => rule.includes('dispatch answer')), command);
  for (const command of spellings.relay) assert.ok(matched(command).some((rule) => rule.includes('review-relay')), command);
  // Read by the package's own check, which reads the raw text, a path, a file
  // name, or quoted text that names them matches none, and neither do the
  // read-only commands, which the project manager runs itself. Claude Code
  // removes quotes first, so it still asks on the quoted searches below.
  for (const command of [
    `${cliSpelling()} dispatch wait 0123456789ab`, 'vibecompass list-sessions', 'vibecompass review-check --session x',
    'node vibecompass/src/cli.js start-session --root r --id x --architecture-doc architecture/platform/project-memory/review-relay.md',
    'git add src/review-relay.js src/tests/review-relay.test.js', 'node --test src/tests/review-relay.test.js', 'sed -n 1,20p review-relay.md',
    'grep -n "review-relay" docs/a.md', 'grep -n \'dispatch start\' notes.md', 'grep -rn "dispatch answer" src', 'echo "vibecompass review-relay"',
  ]) {
    assert.deepEqual(matched(command), [], command);
  }
  // The printed text says what each reading does: a path doesn't ask, a
  // search holding the words still does, quoted or not, and only the
  // package's own check reads the raw text.
  assert.match(printed.out, /so a path that names them, such as review-relay\.md, doesn't ask\./);
  assert.match(printed.out, /Claude Code removes quotes before it matches a rule, so a search that holds the words as a separate word still asks, quoted or not\./);
  assert.match(printed.out, /Only the package's own check of a refusal reads the raw text, quotes included\./);
  assert.doesNotMatch(printed.out, /quoted text that names them doesn't ask/);
  assert.doesNotMatch(printed.out, /\bD-\d{3}\b/);
});

test('a terminal relay go\'s Go: line names the reviewer effort it requested, and one that named none stays as it was (REL6 pass 1, R1.3)', () => {
  const record = {
    gos: [{ kind: 'lane', at: '2026-12-04T10:00:00.000Z', run_id: 'aaaaaaaaaaaa', ceiling: 5, conversation: 'pm', options: { mode: 'auto', reviewer: 'codex', reviewer_model: 'gpt-6.2-astra', reviewer_effort: 'xhigh' }, prompt: { sha256: '0'.repeat(64) } }],
  };
  const relayRuns = [
    { id: 'bbbbbbbbbbbb', go: { at: '2026-12-04T10:01:00.000Z', mode: 'loop', kind: 'normal', ceiling: 5, conversation: 'owner', reviewer_effort: 'xhigh' } },
    { id: 'cccccccccccc', go: { at: '2026-12-04T10:02:00.000Z', mode: 'one-pass', kind: 'past-cap', ceiling: 6, conversation: null, reviewer_effort: null } },
    { id: 'dddddddddddd', go: { at: '2026-12-04T10:03:00.000Z', mode: 'loop', kind: 'normal', ceiling: 5, conversation: null, dispatch_run: 'aaaaaaaaaaaa', reviewer_effort: 'xhigh' } },
  ];
  const lines = renderGoLines({ record, relayRuns, formatTime: (date) => date.toISOString() });
  assert.equal(lines.length, 3, 'a relay inside a dispatched run is covered by its run\'s go');
  assert.match(lines[0], /— lane start, run aaaaaaaaaaaa: mode auto; reviewer codex \(gpt-6.2-astra, effort xhigh\), ceiling 5; prompt sha256 0{64}; conversation pm$/);
  assert.equal(lines[1], 'Go: 2026-12-04T10:01:00.000Z — relay go, run bbbbbbbbbbbb: loop, up to 5 passes; reviewer effort xhigh; conversation owner');
  assert.equal(lines[2], 'Go: 2026-12-04T10:02:00.000Z — relay go, run cccccccccccc: one pass, one pass past the cap; conversation none');
});

// Review pass 1's findings, each with a test that fails without its fix.

async function deadPid() {
  // A process id no running process holds: one that has already exited.
  const { spawnSync } = await import('node:child_process');
  return spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout.trim() * 1;
}

test('recovery and a go are serialized: two recoveries settle a dead run once, and a racing go keeps its run (pass 1, R1.1)', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)] }, { lastText: 'Answered.' }] } });
  await s.wait(s.runIdOf(await s.start()));
  // A run whose process died before its first turn, holding a dead lock.
  const pid = await deadPid();
  const record = await s.record();
  const deadRun = { id: 'dead00000001', go_id: record.gos[0].id, recorded_at: new Date().toISOString(), started_at: new Date().toISOString(), runner: { pid, process_started_at: 'Thu Jan  1 00:00:00 1970' }, step: 'running', turn: null, turns: [], stops: [], ended: null };
  await saveDispatchRecord(s.ws.rootDir, s.laneId, { ...record, runs: [...record.runs, deadRun] });
  await writeFile(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'lock.json'), JSON.stringify({ lane: s.laneId, run_id: deadRun.id, token: 't', pid, process_started_at: 'x', at: new Date().toISOString() }), 'utf8');
  const recover = (runtime = {}) => s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId], { runtime });
  // The first recovery pauses between reading the record and writing it;
  // a second recovery and a go are started in that window.
  let release;
  const paused = new Promise((resolve) => { release = resolve; });
  let reached;
  const atPause = new Promise((resolve) => { reached = resolve; });
  const firstRun = recover({ dispatchHooks: { beforeRecoverySave: async () => { reached(); await paused; } } });
  await atPause;
  const secondRun = recover();
  const answerRun0 = s.answer('Carry on.');
  // Serialized, the go waits behind the paused recovery. Unserialized, it
  // would record and finish its run here, and the paused recovery's write
  // would then erase it; so a go that returns in this window is waited out
  // before the pause ends.
  const early = await Promise.race([answerRun0.then((result) => ({ result })), new Promise((resolve) => setTimeout(() => resolve(null), 1500))]);
  if (early) await s.wait(s.runIdOf(early.result));
  release();
  const [first, second, answered] = await Promise.all([firstRun, secondRun, answerRun0]);
  assert.equal(early, null, 'the go waited for the recovery that held the lane');
  assert.equal(first.error, null, first.error?.message);
  assert.equal(second.error, null, second.error?.message);
  const answerRun = s.runIdOf(answered);
  await s.wait(answerRun);
  assert.equal((await readRunHistory(s.ws.rootDir, deadRun.id)).length, 1, 'the dead run is settled once');
  const after = await s.record();
  assert.ok(after.runs.some((run) => run.id === answerRun && run.ended), 'the go recorded during the recoveries kept its run');
  assert.equal(after.runs.find((run) => run.id === deadRun.id).ended.kind, 'interrupted');
  assert.equal(after.gos.length, 2);
});

test('the runner sends only bytes matching the go\'s digest: a changed scratch copy is refused before any turn (pass 1, R1.2)', async (t) => {
  const s = await setup(t);
  const runId = 'abcdefabcdef';
  const goId = '0123456789ab';
  const token = 'f'.repeat(32);
  const scratch = path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'runs', runId);
  await mkdir(scratch, { recursive: true });
  await writeFile(path.join(scratch, 'prompt.txt'), 'words the owner never approved\n', 'utf8');
  const go = { id: goId, at: new Date().toISOString(), kind: 'lane', lane: s.laneId, run_id: runId, builder_conversation: 'bb11cc22-3333-4444-8555-666677778888', options: { mode: 'auto', reviewer: null, reviewer_model: null, close: false, allow: [], builder_timeout_minutes: 1 }, prompt: { file: s.promptPath, sha256: digestOf(PROMPT), bytes: PROMPT.length }, ceiling: null, conversation: null };
  await saveDispatchRecord(s.ws.rootDir, s.laneId, { format: 1, lane: s.laneId, conversation_id: go.builder_conversation, mode: 'auto', gos: [go], runs: [{ id: runId, go_id: goId, recorded_at: go.at, started_at: null, runner: { pid: process.pid, process_started_at: null }, step: 'starting', turn: null, turns: [], stops: [], ended: null }] });
  await writeFile(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'lock.json'), JSON.stringify({ lane: s.laneId, run_id: runId, token, pid: process.pid, process_started_at: null }), 'utf8');
  const code = await runDispatchedRun({ rootDir: s.ws.rootDir, laneId: s.laneId, runId, token, lockHome: s.home }, { env: s.standin.env });
  assert.equal(code, 1);
  const run = (await s.record()).runs[0];
  assert.equal(run.ended.kind, 'refused');
  assert.match(run.stops[0].reason, /the run's copy of the prompt has SHA-256 [0-9a-f]{64}, not the [0-9a-f]{64} its go recorded, so it changed after the go and nothing was sent to the builder/);
  assert.equal(run.turn, null, 'no turn was recorded or started');
  assert.equal((await s.standin.calls()).filter((call) => call.kind === 'builder').length, 0);
});

test('an ended run whose history line is missing gets exactly one from the next recovery (pass 1, R1.3)', async (t) => {
  const s = await setup(t, { claude: { builderTurns: [{ lastText: 'No lane yet.' }] } });
  const runId = s.runIdOf(await s.start());
  await s.wait(runId);
  const historyFile = path.join(s.ws.rootDir, 'state', 'dispatch', 'history.jsonl');
  // As if the run stopped between recording its end and writing its line.
  await writeFile(historyFile, '', 'utf8');
  assert.equal((await readRunHistory(s.ws.rootDir, runId)).length, 0);
  const recover = () => s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal((await recover()).error, null);
  assert.equal((await recover()).error, null);
  const entries = await readRunHistory(s.ws.rootDir, runId);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].stop, 'lane');
  assert.match(entries[0].text, /The builder's last message:\nNo lane yet\./);
});

test('a close go\'s turn gets the floor check: a refused publish is a refusal, not a question (pass 1, R1.4)', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)] }, { permissionDenials: [{ tool_name: 'Bash', tool_input: { command: 'gh pr merge 12 --squash' } }], lastText: 'I could not merge.' }] } });
  await s.wait(s.runIdOf(await s.start()));
  const stop = await s.wait(s.runIdOf(await s.answer('Close the lane.', ['--close'])));
  assert.equal(stop.code, 0);
  assert.match(stop.out, /stopped: the builder's turn tried a step outside its bounds, refused by the floor deny list \(first: Bash `gh pr merge 12 --squash`\), and lane disp-lane is still open\./);
  assert.match(stop.out, /Refused in the last turn \(1\):\n- Bash `gh pr merge 12 --squash`/);
  const builders = (await s.standin.calls()).filter((call) => call.kind === 'builder');
  assert.match(builders[1].prompt, /^The owner answers:\n\nClose the lane\.\n\nThis is the owner's close go/);
});

test('the wait prints the builder\'s whole last message, however long (pass 1, R1.5)', async (t) => {
  const long = `${'Context line for the owner. '.repeat(300)}\nWhich of the two designs should I build?`;
  const s = await setup(t, { claude: { builderTurns: [{ lastText: long }] } });
  const stop = await s.wait(s.runIdOf(await s.start()));
  assert.ok(long.length > 8000);
  assert.ok(stop.out.includes(`The builder's last message:\n${long}`), 'the message reaches the owner whole');
  assert.ok(stop.out.includes('Which of the two designs should I build?'));
});

// ---------------------------------------------------------------------------
// Round 2: the relay inside a run, the close go, close-session, the Go: lines,
// the locks, the stops, and the stage (D-424 item 10, D-425 item 14).

const ONE_FINDING = { read: 'the diff', verdicts: [], findings: [{ severity: 'P2', finding: 'the answer is off by one', evidence: ['src/index.js:1'] }], summary: 'One finding.' };
const CONFIRM_R11 = { read: 'response 1 and the fix', verdicts: [{ id: 'R1.1', status: 'confirmed', severity: 'P2', reason: 'fixed', evidence: [] }], findings: [], summary: 'Confirmed.' };
const PM_B = 'cc33dd44-5555-4666-8777-888899990000';

function setHandoff(text) {
  return { type: 'set-builder-handoff', text };
}

function respondR11(ws) {
  return [
    { type: 'append-review-log', lines: ['- response 1 | 2026-11-29 22:00 -08:00 | Claude Opus 5.5', '  - R1.1 | P2 | accepted | fixed the answer'] },
    { type: 'write-file', path: path.join(ws.appDir, 'src', 'index.js'), content: 'export const answer = 43;\n' },
    { type: 'mark-ready' },
  ];
}

function closeSession(ws, laneId) {
  return { type: 'run', command: 'node', args: [CLI_PATH, 'close-session', '--root', ws.rootDir, '--session', laneId, '--title', 'Dispatched lane', '--completed', 'the work', '--next-step', 'the next thing', '--architecture-docs', 'not-needed', '--decision-log', 'not-needed', '--session-maintenance', 'not-needed'], cwd: ws.tempDir };
}

/** A lane started with a reviewer, run to a clean pass: pass 1 with R1.1, the relayed answer, pass 2 clean. */
async function laneToCleanPass(t, { laneId = 'disp-lane', startEnv = {}, extraFirst = [], relayBuilder = {}, startArgs = [] } = {}) {
  const s = await setup(t, { laneId });
  await s.standin.setScenario({
    codex: { version: '0.171.0', reviewTurns: [{ answer: ONE_FINDING, threadId: 'thread-d' }, { answer: CONFIRM_R11 }] },
    claude: { version: '2.1.330', builderTurns: [
      { hooksBefore: 3, actions: [startLane(s.ws, laneId), setHandoff('The answer is ready.'), markReady(), ...extraFirst], lastText: 'Marked.' },
      { actions: respondR11(s.ws), ...relayBuilder },
    ] },
  });
  const started = await s.start(['--reviewer', 'codex', '--reviewer-model', 'gpt-6.2-astra', ...startArgs], { env: { ...s.standin.env, ...startEnv } });
  const runId = s.runIdOf(started);
  const stop = await s.wait(runId);
  return { s, runId, stop, started };
}

// PM14 (D-427): the effort levels through a dispatched run.

test('a lane start\'s levels reach every turn of its run: the reviewer\'s -c on fresh and resumed passes, the builder\'s --effort on its own and the relayed turn, and the lines that show them', async (t) => {
  const { s, runId, stop, started } = await laneToCleanPass(t, { startArgs: ['--reviewer-effort', 'xhigh', '--builder-effort', 'low'] });
  assert.equal(stop.code, 0, stop.out);
  assert.match(started.out, new RegExp(`Dispatched run ${runId} on lane disp-lane: lane start, mode auto, reviewer Codex \\(gpt-6.2-astra, effort xhigh\\), ceiling 3, builder effort low, prompt sha256 `));
  const calls = await s.standin.calls();
  const catalogAt = calls.findIndex((call) => call.kind === 'catalog');
  assert.ok(catalogAt >= 0 && catalogAt < calls.findIndex((call) => call.kind === 'builder'), 'the catalog was read before the first turn');
  assert.deepEqual(calls[catalogAt].args, ['debug', 'models', '--bundled']);
  const reviews = calls.filter((call) => call.kind === 'review');
  assert.equal(reviews.length, 2);
  for (const review of reviews) {
    assert.equal(review.args[review.args.lastIndexOf('-c') + 1], 'model_reasoning_effort="xhigh"');
    assert.ok(review.args.includes('web_search="disabled"'), 'web search off on fresh and resumed passes (REL9 pass 1, R1.1)');
    assert.ok(review.args.includes('--ignore-user-config'));
  }
  assert.equal(reviews[1].args[1], 'resume', 'the second pass resumes the thread with the same level');
  const builders = calls.filter((call) => call.kind === 'builder');
  assert.equal(builders.length, 2);
  for (const builder of builders) assert.equal(builder.args[builder.args.indexOf('--effort') + 1], 'low');
  assert.equal(builders[1].relayTurn, true, 'the relayed builder turn carries the run\'s level too');
  const record = await s.record();
  assert.equal(record.reviewer_effort, 'xhigh');
  assert.equal(record.builder_effort, 'low');
  assert.deepEqual([record.gos[0].options.reviewer_effort, record.gos[0].options.builder_effort], ['xhigh', 'low']);
  const wip = await readFile(path.join(s.lane.laneDir, 'wip.md'), 'utf8');
  assert.match(wip, /- pass 1 \| [^|]+ \| Codex 0\.171\.0 \(gpt-6.2-astra requested, effort xhigh requested\) via the relay \| relay write /);
  const relay = JSON.parse(await readFile(path.join(s.lane.laneDir, 'relay.json'), 'utf8'));
  assert.equal(relay.run.go.reviewer_effort, 'xhigh');

  // An answer that names no level takes the lane start's; one that names a
  // builder level holds for its own run, and the lane start's stays.
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [], lastText: 'One.' }, { actions: [], lastText: 'Two.' }, { actions: [closeSession(s.ws, s.laneId)], lastText: 'Closed.' }] } });
  const plain = s.runIdOf(await s.answer('Go on.'));
  assert.equal((await s.wait(plain)).code, 0);
  const named = s.runIdOf(await s.answer('Go on harder.', ['--builder-effort', 'high']));
  assert.equal((await s.wait(named)).code, 0);
  const closed = s.runIdOf(await s.answer('Close it.', ['--close']));
  const closeStop = await s.wait(closed);
  assert.equal(closeStop.code, 0, closeStop.out);
  const later = (await s.standin.calls()).filter((call) => call.kind === 'builder').slice(2);
  assert.deepEqual(later.map((call) => call.args[call.args.indexOf('--effort') + 1]), ['low', 'high', 'low']);
  const note = await readFile(path.join(s.ws.rootDir, /its note is (\S+)\./.exec(closeStop.out)[1]), 'utf8');
  const goLines = note.split('\n').filter((line) => line.startsWith('- Go: '));
  assert.match(goLines[0], /— lane start, run [0-9a-f]{12}: mode auto; reviewer codex \(gpt-6.2-astra, effort xhigh\), ceiling 3; builder effort low; prompt sha256 /);
  assert.match(goLines[2], /— answer, run [0-9a-f]{12}: mode auto; builder effort high; text sha256 /);
  assert.match(goLines[3], /— close go, run [0-9a-f]{12}: mode auto; builder effort low; text sha256 /);
  assert.match(note, /reviewers: Codex 0\.171\.0 \(gpt-6.2-astra requested, effort xhigh requested\) via the relay/);
});

test('a go whose level fails its check is refused with nothing recorded or started', async (t) => {
  const s = await setup(t);
  const nothing = () => assert.equal(existsSync(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId)), false, 'nothing recorded');
  const cases = [
    [['--builder-effort', 'ultra'], /--builder-effort must be one of low, medium, high, xhigh, max/],
    [['--builder-effort', 'bogus'], /--builder-effort must be one of/],
    [['--reviewer-effort', 'high'], /--reviewer-effort needs a reviewer in the same go/],
    [['--reviewer-model', 'gpt-small', '--reviewer-effort', 'max'], /dispatch start is refused: gpt-small doesn't advertise effort max: it takes low, medium, high, xhigh \(default medium\)\. Nothing was recorded or started\./],
    [['--reviewer-model', 'gpt-unlisted', '--reviewer-effort', 'high'], /gpt-unlisted isn't in this Codex version's bundled model catalog/],
    [['--reviewer', 'claude', '--reviewer-effort', 'high'], /refused/],
  ];
  // The test's models are listed with 0.171.0 here, so the effort check is what refuses (REL9).
  const models = { codex: { darwin: { '0.171.0': ['gpt-6.2-astra', 'gpt-small', 'gpt-unlisted'] } } };
  for (const [extra, expected] of cases) {
    const result = await s.start(extra, { runtime: { supportedReviewerModels: models } });
    assert.match(result.error?.message ?? '', expected, extra.join(' '));
    nothing();
  }
  await s.standin.setScenario({ claude: { version: '2.1.330' }, codex: { version: '0.171.0', catalogExit: 2 } });
  const unreadable = await s.start(['--reviewer-model', 'gpt-6.2-astra', '--reviewer-effort', 'high']);
  assert.match(unreadable.error?.message ?? '', /Codex's bundled model catalog couldn't be read \(`codex debug models --bundled`: exit 2: catalog unavailable\)/);
  nothing();
  assert.equal((await s.standin.calls()).filter((call) => call.kind === 'builder').length, 0, 'no turn ran');
});

test('a go naming a model its installed Codex wasn\'t checked with is refused, naming the listed pairs, with nothing recorded or started (REL9 pass 2, R1.1)', async (t) => {
  const s = await setup(t);
  const result = await s.start(['--reviewer-model', 'gpt-6.3-astra']);
  assert.match(result.error?.message ?? '', /dispatch start is refused: Codex 0\.171\.0 wasn't checked with gpt-6\.3-astra, so the relay doesn't start it as the reviewer: .*Listed on darwin: 0\.171\.0 with gpt-6\.2-astra; 0\.177\.3 with gpt-6\.3-astra\..* Nothing was recorded or started\./);
  assert.equal(existsSync(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId)), false, 'nothing recorded');
  assert.equal((await s.standin.calls()).filter((call) => call.kind === 'builder' || call.kind === 'review').length, 0, 'no turn ran');
  // Pass 3, R3.1: a go with the Codex reviewer and no model names the pairs too.
  const none = await s.start(['--reviewer', 'codex']);
  assert.match(none.error?.message ?? '', /The Codex reviewer needs --reviewer-model .*listed on darwin: 0\.171\.0 with gpt-6\.2-astra; 0\.177\.3 with gpt-6\.3-astra\./);
  assert.equal(existsSync(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId)), false, 'nothing recorded');
});

test('an answer whose reviewer model doesn\'t take the lane start\'s level is refused before it is recorded', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ hooksBefore: 1, actions: [startLane(s.ws, s.laneId)], lastText: 'Which file?' }] } });
  const first = s.runIdOf(await s.start(['--reviewer-model', 'gpt-6.2-astra', '--reviewer-effort', 'max']));
  assert.equal((await s.wait(first)).code, 0);
  const before = await s.record();
  const refused = await s.answer('This one.', ['--reviewer-model', 'gpt-small'], { runtime: { supportedReviewerModels: { codex: { darwin: { '0.171.0': ['gpt-6.2-astra', 'gpt-small'] } } } } });
  assert.match(refused.error?.message ?? '', /dispatch answer is refused: gpt-small doesn't advertise effort max: .* The level is the lane start's; name another with --reviewer-effort\. Nothing was recorded or started\./);
  assert.deepEqual((await s.record()).gos.length, before.gos.length, 'nothing recorded');
});

test('an answer whose record changes between the levels\' check and its admission is refused, recording nothing (pass 1, R1.3)', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ hooksBefore: 1, actions: [startLane(s.ws, s.laneId)], lastText: 'Which file?' }] } });
  const first = s.runIdOf(await s.start(['--reviewer-model', 'gpt-6.2-astra', '--reviewer-effort', 'max', '--builder-effort', 'high']));
  assert.equal((await s.wait(first)).code, 0);
  const catalog = { ok: true, error: null, models: [{ slug: 'gpt-6.2-astra', defaultLevel: 'low', levels: ['low', 'medium', 'max'] }] };
  for (const [label, change] of [
    ['the lane start\'s level', (record) => ({ ...record, reviewer_effort: 'medium' })],
    ['the builder level', (record) => ({ ...record, builder_effort: 'low' })],
    ['the conversation', (record) => ({ ...record, conversation_id: '11111111-2222-4333-8444-555555555555' })],
  ]) {
    const before = await s.record();
    const capture = captureIo();
    // The catalog read comes after the levels were taken from the record and
    // before admission; the record changes on disk in between.
    const go = runDispatchGo({ action: 'answer', rootDir: s.ws.rootDir, sessionId: s.laneId, text: 'This one.', reviewer: 'codex', reviewerModel: 'gpt-6.2-astra' }, {
      io: capture.io,
      env: s.standin.env,
      platform: 'darwin',
      userInfo: { homedir: s.home },
      readCodexModelCatalog: async () => {
        await saveDispatchRecord(s.ws.rootDir, s.laneId, change(await s.record()));
        return catalog;
      },
    });
    await assert.rejects(go, /dispatch answer is refused: lane disp-lane's dispatch record changed while the go was being checked, so the levels it takes from the lane start can't be confirmed\. Give the go again\. Nothing was recorded or started\./, label);
    const after = await s.record();
    assert.equal(after.gos.length, before.gos.length, `${label}: nothing recorded`);
    await saveDispatchRecord(s.ws.rootDir, s.laneId, before);
  }
  assert.equal((await s.standin.calls()).filter((call) => call.kind === 'builder').length, 1, 'no answer turn ran');
});

test('a lane start to its first mark, then the relay\'s loop in the same run to a clean pass', async (t) => {
  const { s, runId, stop } = await laneToCleanPass(t);
  assert.equal(stop.code, 0, stop.out);
  assert.match(stop.out, new RegExp(`^Run ${runId} on lane disp-lane stopped: the relay stopped: pass 2 is clean: nothing is open or waiting\\.`, 'm'));
  assert.match(stop.out, /close the lane: `.+ dispatch answer --root .+ --session disp-lane --close --text '<your close request>'`/);
  const record = await s.record();
  const calls = await s.standin.calls();
  const builders = calls.filter((call) => call.kind === 'builder');
  assert.equal(builders.length, 2);
  // The relay's turn resumes the recorded conversation with the shared flags and the relay's fixed text.
  assert.deepEqual(builders[1].args.slice(0, 7), ['-p', '--resume', record.conversation_id, '--permission-mode', 'auto', '--permission-prompts', 'none']);
  assert.match(builders[1].prompt, /^address review disp-lane\n/);
  assert.ok(builders[1].prompt.includes(`\`${cliSpelling()} ready-for-review --root `));
  assert.match(builders[1].prompt, /Keep scratch files you need in a later turn in the lane temp dir, .+disp-lane: a resumed turn has no scratchpad of its own\./);
  assert.equal(builders[1].relayTurn, true);
  assert.match(builders[1].env.TMPDIR, /disp-lane$/);
  assert.deepEqual(builders[1].env.claudeNames, []);
  assert.equal(calls.filter((call) => call.kind === 'review').length, 2);
  const relay = JSON.parse(await readFile(path.join(s.lane.laneDir, 'relay.json'), 'utf8'));
  assert.equal(relay.run.go.dispatch_run, runId, 'the loop\'s go is the dispatched run\'s');
  assert.equal(relay.conversation_lock, null, 'the run\'s conversation lock stays the run\'s');
  assert.equal(record.runs[0].stops.length, 1);
  assert.equal(existsSync(path.join(s.lane.laneDir, 'relay.lock')), false);
  assert.equal(existsSync(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'lock.json')), false);
  const lanes = (await s.cli(['list-sessions', '--root', s.ws.rootDir, '--json'])).out;
  assert.equal(JSON.parse(lanes).lanes[0].stage, 'review clean');
});

test('a clean lane through a close go\'s turn: close-session passes, the note holds every Go: line, and the wait reads the close after its state is gone', async (t) => {
  const { s, runId } = await laneToCleanPass(t, { startEnv: { CLAUDE_CODE_SESSION_ID: PM_CONVERSATION } });
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [closeSession(s.ws, s.laneId)], lastText: 'Closed.' }] } });
  const closeRun = s.runIdOf(await s.answer('Close the lane.', ['--close'], { env: { ...s.standin.env, CLAUDE_CODE_SESSION_ID: PM_B } }));
  const stop = await s.wait(closeRun);
  assert.equal(stop.code, 0, stop.out);
  assert.match(stop.out, /stopped: lane disp-lane closed in the close go's turn; its note is sessions\/2026-\d\d-\d\d-\d+-dispatched-lane\.md\./);
  const closeCall = (await s.standin.calls()).find((call) => call.action === 'run' && call.argv[1] === 'close-session');
  assert.equal(closeCall.status, 0, closeCall.stderr);
  const note = await readFile(path.join(s.ws.rootDir, /its note is (\S+)\./.exec(stop.out)[1]), 'utf8');
  const goLines = note.split('\n').filter((line) => line.startsWith('- Go: '));
  assert.equal(goLines.length, 2, note);
  assert.match(goLines[0], new RegExp(`^- Go: \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d [+-]\\d\\d:\\d\\d — lane start, run ${runId}: mode auto; reviewer codex \\(gpt-6.2-astra\\), ceiling 3; prompt sha256 ${digestOf(PROMPT)}; conversation ${PM_CONVERSATION}$`));
  assert.match(goLines[1], new RegExp(`— close go, run ${closeRun}: mode auto; text sha256 [0-9a-f]{64}; conversation ${PM_B}$`));
  assert.match(note, /- Passes: 2 against a cap of 3; reviewers: Codex 0\.171\.0 \(gpt-6.2-astra requested\) via the relay\n- Go: /);
  assert.equal(existsSync(s.lane.laneDir), false, 'the lane folder is gone');
  assert.equal(existsSync(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'lock.json')), false, 'the run let its lock go');
  assert.equal((await readRunHistory(s.ws.rootDir, closeRun))[0].note, /its note is (\S+)\./.exec(stop.out)[1]);
  // The next dispatch command removes the closed lane's state; the wait still reads the close from the history.
  await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', 'another-lane']);
  assert.equal(existsSync(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId)), false);
  const late = await s.wait(closeRun);
  assert.match(late.out, /stopped: lane disp-lane closed in the close go's turn; its note is sessions\//);
});

test('close-session is refused from a lane start\'s turn, a plain answer\'s turn, a relay turn, another run\'s turn, and an unrelated process carrying the live close go\'s marker', async (t) => {
  const s = await setup(t);
  const release = path.join(s.ws.tempDir, 'release');
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [
    { actions: [startLane(s.ws, s.laneId), closeSession(s.ws, s.laneId)] },
    { actions: [closeSession(s.ws, s.laneId)] },
    { waitFor: release, actions: [] },
  ] } });
  await s.wait(s.runIdOf(await s.start()));
  await s.wait(s.runIdOf(await s.answer('Close it, please.')));
  const fromTurns = (await s.standin.calls()).filter((call) => call.action === 'run' && call.argv[1] === 'close-session');
  assert.match(fromTurns[0].stderr, /close-session is refused inside this dispatched turn: run [0-9a-f]{12}'s go is a lane start, not a close go/);
  assert.match(fromTurns[1].stderr, /close-session is refused inside this dispatched turn: run [0-9a-f]{12}'s go is an answer without the close flag, not a close go/);
  const relayed = await s.cli(['close-session', '--root', s.ws.rootDir, '--session', s.laneId, '--title', 'x', '--completed', 'x', '--next-step', 'x', '--architecture-docs', 'not-needed', '--decision-log', 'not-needed', '--session-maintenance', 'not-needed'], { env: { ...s.standin.env, VIBECOMPASS_RELAY_TURN: 'token' } });
  assert.match(relayed.error?.message ?? '', /close-session is refused inside a relayed builder turn/);
  // A live close go's turn, and close-session run from outside its process tree with its marker.
  const closeRun = s.runIdOf(await s.answer('Close the lane.', ['--close']));
  let run;
  for (let index = 0; index < 100; index += 1) {
    run = (await s.record()).runs.find((item) => item.id === closeRun);
    if (run?.turn?.pgid) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const closeArgs = ['close-session', '--root', s.ws.rootDir, '--session', s.laneId, '--title', 'x', '--completed', 'x', '--next-step', 'x', '--architecture-docs', 'not-needed', '--decision-log', 'not-needed', '--session-maintenance', 'not-needed'];
  const outsider = await s.cli(closeArgs, { env: { ...s.standin.env, VIBECOMPASS_DISPATCH_TURN: `${closeRun}/${run.turn.id}` } });
  assert.match(outsider.error?.message ?? '', new RegExp(`close-session is refused inside this dispatched turn: this process's chain of parents doesn't reach the turn's process ${run.turn.pid}`));
  const otherRun = await s.cli(closeArgs, { env: { ...s.standin.env, VIBECOMPASS_DISPATCH_TURN: `0123456789ab/${run.turn.id}` } });
  assert.match(otherRun.error?.message ?? '', /lane disp-lane has no dispatched run 0123456789ab/);
  const plain = await s.cli(closeArgs);
  assert.match(plain.error?.message ?? '', new RegExp(`close-session is refused: a dispatched run is live on lane disp-lane \\(run ${closeRun}`));
  await writeFile(release, 'go', 'utf8');
  const stop = await s.wait(closeRun);
  assert.match(stop.out, /the close go's turn ended with lane disp-lane still open/);
  assert.ok(existsSync(s.lane.laneDir), 'no refused close removed the lane');
});

test('a terminal relay and a second dispatch, started between a builder turn and the next pass, are refused, and the run keeps its locks', async (t) => {
  const s = await setup(t);
  const release = path.join(s.ws.tempDir, 'release-review');
  await s.standin.setScenario({
    codex: { version: '0.171.0', reviewTurns: [{ waitFor: release, answer: { read: 'r', verdicts: [], findings: [], summary: 'Clean.' } }] },
    claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId), setHandoff('Ready.'), markReady()] }] },
  });
  const runId = s.runIdOf(await s.start(['--reviewer-model', 'gpt-6.2-astra']));
  for (let index = 0; index < 200 && !(await s.standin.calls()).some((call) => call.kind === 'review'); index += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  const relay = await s.cli(['review-relay', '--root', s.ws.rootDir, '--session', s.laneId, '--reviewer-model', 'gpt-6.2-astra', '--one-pass']);
  assert.match(relay.error?.message ?? '', new RegExp(`Lane disp-lane is held by a live dispatched run \\(run ${runId}, process \\d+\\); the relay refuses while it runs`));
  const second = await s.answer('Me too.');
  assert.match(second.error?.message ?? '', new RegExp(`a dispatched run is live on lane disp-lane \\(run ${runId}\\)`));
  const record = await s.record();
  const lock = JSON.parse(await readFile(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'lock.json'), 'utf8'));
  const relayLock = JSON.parse(await readFile(path.join(s.lane.laneDir, 'relay.lock'), 'utf8'));
  assert.equal(lock.pid, record.runs[0].runner.pid);
  assert.equal(relayLock.run_id, runId, 'the run holds relay.lock as the same owner');
  assert.equal(relayLock.pid, record.runs[0].runner.pid);
  await writeFile(release, 'go', 'utf8');
  const stop = await s.wait(runId);
  assert.match(stop.out, /the relay stopped: pass 1 is clean/);
});

test('a relay turn\'s refusal the deny list doesn\'t cover is reported when the turn still answered and marked, and every stop is kept across runs', async (t) => {
  const { s, runId, stop } = await laneToCleanPass(t, { relayBuilder: { permissionDenials: [{ tool_name: 'Bash', tool_input: { command: 'cd ../other && git log -1' } }] } });
  assert.match(stop.out, /the relay stopped: pass 2 is clean/);
  assert.match(stop.out, /Refused and reported while the run went on \(1\):\n- Bash `cd \.\.\/other && git log -1`/);
  // A second run on the lane: both runs keep their stops, and so do the relay's runs.
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ lastText: 'Nothing more to do.' }] } });
  const second = s.runIdOf(await s.answer('Anything left?'));
  await s.wait(second);
  const record = await s.record();
  assert.deepEqual(record.runs.map((run) => [run.id, run.stops.length, run.ended.kind]), [[runId, 1, 'clean'], [second, 1, 'builder-question']]);
  const relay = JSON.parse(await readFile(path.join(s.lane.laneDir, 'relay.json'), 'utf8'));
  assert.equal(relay.runs.length, 1);
  assert.equal(relay.runs[0].stops.at(-1).kind, 'clean');
  // A terminal relay run adds its own run, with the go's conversation field.
  await s.standin.setScenario({ codex: { version: '0.171.0', reviewTurns: [{ answer: { read: 'r', verdicts: [], findings: [], summary: 'Clean.' } }] }, claude: { version: '2.1.330' } });
  await s.cli(['ready-for-review', '--root', s.ws.rootDir, '--session', s.laneId, '--path', 'app:src/index.js']);
  const terminal = await s.cli(['review-relay', '--root', s.ws.rootDir, '--session', s.laneId, '--reviewer-model', 'gpt-6.2-astra', '--one-pass'], { env: { ...s.standin.env, CLAUDE_CODE_SESSION_ID: PM_B } });
  assert.equal(terminal.code, 0, terminal.out + (terminal.error?.message ?? ''));
  const after = JSON.parse(await readFile(path.join(s.lane.laneDir, 'relay.json'), 'utf8'));
  assert.equal(after.runs.length, 2);
  assert.equal(after.runs[1].go.conversation, PM_B);
  assert.equal(after.runs[1].go.dispatch_run, undefined);
  assert.equal(after.runs[0].stops.length, 1, 'the first run\'s stop is still there');
});

test('a lane closed by hand: no Go: line without a dispatch go; with one, a terminal go names no conversation and the hand close takes the dispatch state', async (t) => {
  const plain = await setup(t, { laneId: 'hand-lane' });
  await plain.cli(['start-session', '--root', plain.ws.rootDir, '--id', 'hand-lane', '--working-on', 'by hand', '--no-brief']);
  const { writeReviewLog } = await import('./fixtures/relay-fixtures.js');
  await writeReviewLog({ wipPath: path.join(plain.ws.rootDir, 'sessions', 'active', 'hand-lane', 'wip.md') }, ['- pass 1 | 2026-11-29 10:00 PST | Codex (GPT-6) | the diff | no findings']);
  const closeArgs = (laneId) => ['close-session', '--root', plain.ws.rootDir, '--session', laneId, '--title', `Closed ${laneId}`, '--completed', 'x', '--next-step', 'y', '--architecture-docs', 'not-needed', '--decision-log', 'not-needed', '--session-maintenance', 'not-needed'];
  const closed = await plain.cli(closeArgs('hand-lane'));
  assert.equal(closed.code, 0, closed.error?.message);
  const note = await readFile(/Wrote (\S+)/.exec(closed.out)[1], 'utf8');
  assert.doesNotMatch(note, /- Go: /, 'a lane never dispatched gets no Go: line');

  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)], lastText: 'Opened.' }] } });
  const runId = s.runIdOf(await s.start());
  await s.wait(runId);
  await writeReviewLog(s.lane.laneDir ? { wipPath: path.join(s.lane.laneDir, 'wip.md') } : null, ['- pass 1 | 2026-11-29 10:00 PST | Codex (GPT-6) | the diff | no findings']);
  const byHand = await s.cli(['close-session', '--root', s.ws.rootDir, '--session', s.laneId, '--title', 'Closed by hand', '--completed', 'x', '--next-step', 'y', '--architecture-docs', 'not-needed', '--decision-log', 'not-needed', '--session-maintenance', 'not-needed']);
  assert.equal(byHand.code, 0, byHand.error?.message);
  const dispatchedNote = await readFile(/Wrote (\S+)/.exec(byHand.out)[1], 'utf8');
  assert.match(dispatchedNote, new RegExp(`- Go: .+ — lane start, run ${runId}: mode auto; prompt sha256 [0-9a-f]{64}; conversation none`));
  assert.equal(existsSync(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId)), false, 'the hand close took the lane\'s dispatch state');
  assert.equal((await readRunHistory(s.ws.rootDir, runId)).length, 1, 'the history keeps the run');
});

test('the stage shows a dispatched builder turn in list-sessions', async (t) => {
  const s = await setup(t);
  const release = path.join(s.ws.tempDir, 'release');
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)] }, { waitFor: release }] } });
  await s.wait(s.runIdOf(await s.start()));
  const runId = s.runIdOf(await s.answer('Keep going.'));
  for (let index = 0; index < 100 && !(await s.record()).runs.at(-1).turn?.pgid; index += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  const live = JSON.parse((await s.cli(['list-sessions', '--root', s.ws.rootDir, '--json'])).out).lanes[0];
  assert.equal(live.stage, 'building');
  assert.equal(live.stageReason, `dispatched run ${runId}, the builder's answer turn`);
  await writeFile(release, 'go', 'utf8');
  await s.wait(runId);
  const after = JSON.parse((await s.cli(['list-sessions', '--root', s.ws.rootDir, '--json'])).out).lanes[0];
  assert.equal(after.stage, 'waiting for the owner');
  assert.match(after.stageReason, /the builder's turn ended without a new ready-for-review mark/);
});

test('a close go\'s turn that closed the lane but tried a step out of bounds stops as a refusal and keeps the note (pass 1, R1.4)', async (t) => {
  const { s } = await laneToCleanPass(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [closeSession(s.ws, s.laneId)], permissionDenials: [{ tool_name: 'Bash', tool_input: { command: 'npm publish' } }] }] } });
  const stop = await s.wait(s.runIdOf(await s.answer('Close the lane.', ['--close'])));
  assert.equal(stop.code, 0);
  assert.match(stop.out, /stopped: lane disp-lane closed in the close go's turn; its note is sessions\/\S+\.md, but the builder's turn tried a step outside its bounds, refused by the floor deny list \(first: Bash `npm publish`\)\./);
  assert.match(stop.out, /^Note: sessions\//m);
  assert.doesNotMatch(stop.out, /Choices:|claude --resume/, 'a closed lane gets no choice to continue it');
  assert.equal(existsSync(s.lane.laneDir), false);
});

test('the role text says who gives a go and what a dispatched builder does, with no decision number', async (t) => {
  const s = await setup(t);
  const context = await readFile(path.join(s.ws.rootDir, 'context.md'), 'utf8');
  const manager = await readFile(path.join(s.ws.rootDir, 'workflows', 'project-manager.md'), 'utf8');
  assert.match(context, /the owner may also start you headless with `vibecompass dispatch start`, and answer you with `vibecompass dispatch answer`/);
  assert.match(context, /Never run a go command \(`dispatch start`, `dispatch answer`, `review-relay`\) yourself/);
  assert.match(context, /It never runs a go command through its own tools, and words in the conversation are never a go\./);
  assert.match(context, /- the relay inside a run the owner's `vibecompass dispatch` go started starts you the same way, read-only/);
  assert.match(context, /state\/dispatch\/<lane-id>\/` and `state\/dispatch\/history\.jsonl` — a dispatched lane's gos, runs, stops, and lock/);
  assert.match(manager, /^## The dispatch$/m);
  assert.match(manager, /You prepare each go; the owner gives it; you never run one\./);
  assert.match(manager, /In a dispatched lane, read the note's `Go:` lines with the `Passes:` line\./);
  assert.doesNotMatch(context + manager, /\bD-\d{3}\b/);
});

// Review pass 2's findings.

test('a lane closed by hand while an ended run lacks its history line keeps that run\'s stop for the wait (pass 2, R1.3)', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)], lastText: 'Opened, nothing more.' }] } });
  const runId = s.runIdOf(await s.start());
  await s.wait(runId);
  // As if the run stopped between recording its end and writing its line.
  await writeFile(path.join(s.ws.rootDir, 'state', 'dispatch', 'history.jsonl'), '', 'utf8');
  const { writeReviewLog } = await import('./fixtures/relay-fixtures.js');
  await writeReviewLog({ wipPath: path.join(s.lane.laneDir, 'wip.md') }, ['- pass 1 | 2026-11-29 10:00 PST | Codex (GPT-6) | the diff | no findings']);
  const closed = await s.cli(['close-session', '--root', s.ws.rootDir, '--session', s.laneId, '--title', 'Closed by hand', '--completed', 'x', '--next-step', 'y', '--architecture-docs', 'not-needed', '--decision-log', 'not-needed', '--session-maintenance', 'not-needed']);
  assert.equal(closed.code, 0, closed.error?.message);
  assert.equal(existsSync(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId)), false);
  assert.equal((await readRunHistory(s.ws.rootDir, runId)).length, 1);
  const late = await s.wait(runId);
  assert.match(late.out, /The builder's last message:\nOpened, nothing more\./);
});

test('a relayed builder turn that outlives the run keeps the lane and conversation reserved until it ends; recovery then settles the relay too, and the next answer reaches the builder (pass 2 and pass 3, R2.1)', async (t) => {
  const s = await setup(t);
  const release = path.join(s.ws.tempDir, 'release-relayed');
  await s.standin.setScenario({
    codex: { version: '0.171.0', reviewTurns: [{ answer: ONE_FINDING }, { answer: CONFIRM_R11 }] },
    claude: { version: '2.1.330', builderTurns: [
      { actions: [startLane(s.ws, s.laneId), setHandoff('Ready.'), markReady()] },
      { waitFor: release, actions: respondR11(s.ws) },
      { lastText: 'Which test should I add next?' },
    ] },
  });
  const runId = s.runIdOf(await s.start(['--reviewer-model', 'gpt-6.2-astra']));
  const relayPath = path.join(s.lane.laneDir, 'relay.json');
  let relay = null;
  for (let index = 0; index < 300; index += 1) {
    relay = existsSync(relayPath) ? JSON.parse(await readFile(relayPath, 'utf8')) : null;
    if (relay?.step === 'builder-turn' && relay.turn?.pgid) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(relay?.step, 'builder-turn', 'the relayed builder turn started');
  const relayTurnId = relay.turn.id;
  await waitForPromptRead(s, 'builder', 2);
  process.kill((await s.record()).runs[0].runner.pid, 'SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const refused = await s.answer('Something else.');
  assert.match(refused.error?.message ?? '', new RegExp(`dispatch answer is refused: run ${runId} on lane disp-lane stopped without recording its end, and the relay inside it has its builder turn for pass 1 still running`));
  const reserved = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal(reserved.code, 1);
  // One command settles the run and the relay inside it.
  assert.match(reserved.out, /The lane and its conversation stay reserved, and nothing sends a signal: let that turn finish, or stop its processes, then run `.+ dispatch recover --root .+ --session disp-lane`\./);
  assert.equal((await s.record()).runs.length, 1, 'nothing of the refused go was recorded');
  await writeFile(release, 'go', 'utf8');
  for (let index = 0; index < 200; index += 1) {
    const builders = (await s.standin.calls()).filter((call) => call.action === 'mark-ready');
    if (builders.length >= 2) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await new Promise((resolve) => setTimeout(resolve, 500));
  const settled = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal(settled.code, 0, settled.out);
  // The reason names the relay's turn, not the owner-text turn before it.
  assert.match(settled.out, new RegExp(`Run ${runId} on lane disp-lane stopped: the run's process stopped during the relay's builder turn for pass 1, whose process group has ended \\(.+\\); that turn may have run partly\\. Recovery recorded its end and settled the relay's state; a new go continues\\.`));
  assert.doesNotMatch(settled.out, /no model turn ran/);
  assert.equal((await s.record()).runs[0].ended.kind, 'interrupted');
  relay = JSON.parse(await readFile(relayPath, 'utf8'));
  assert.equal(relay.turn.id, relayTurnId);
  assert.ok(relay.turn.ended && relay.turn.reported_at, 'the relay\'s turn is recorded ended and reported');
  assert.equal(relay.turn.possibly_partial, true);
  assert.equal(relay.run.stopped.kind, 'interrupted', 'the relay\'s run is closed, so no later relay restarts its go');
  // The next answer is admitted, takes the conversation lock, and reaches the builder.
  const nextRunId = s.runIdOf(await s.answer('Carry on with the tests.'));
  const stop = await s.wait(nextRunId);
  assert.equal(stop.code, 0, stop.out);
  assert.match(stop.out, /The builder's last message:\nWhich test should I add next\?/);
  const builders = (await s.standin.calls()).filter((call) => call.kind === 'builder');
  assert.equal(builders.length, 3);
  assert.deepEqual(builders[2].args.slice(0, 3), ['-p', '--resume', (await s.record()).conversation_id]);
  assert.match(builders[2].prompt, /Carry on with the tests\./);
});

test('an answer go whose conversation lock is still reserved is refused before anything is recorded (pass 3, R2.1)', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)] }] } });
  await s.wait(s.runIdOf(await s.start()));
  const record = await s.record();
  // As if a relay in a terminal on another lane, whose mark named this
  // conversation, died during a builder turn: its lock stays with a dead
  // holder and an unfinished turn. (The same on this lane is refused earlier,
  // by the relay state the go reads first: pass 4, R4.1.)
  const { conversationLockPath, emptyRelayState, saveRelayState } = await import('../relay-state.js');
  const otherLaneDir = path.join(s.ws.rootDir, 'sessions', 'active', 'other-lane');
  await mkdir(otherLaneDir, { recursive: true });
  await saveRelayState(otherLaneDir, { ...emptyRelayState('other-lane'), run: { id: 'dead00000001', started_at: new Date().toISOString(), go: { mode: 'loop', kind: 'normal' } }, step: 'builder-turn', turn: { id: 'cafe00000001', role: 'builder', pass: 1, pid: null, pgid: null, prompt_sent: false, started_at: new Date().toISOString(), ended: null } });
  const lockPath = conversationLockPath(record.conversation_id, { homedir: s.home });
  await mkdir(path.dirname(lockPath), { recursive: true });
  await writeFile(lockPath, `${JSON.stringify({ conversation_id: record.conversation_id, root: s.ws.rootDir, lane: 'other-lane', run_id: 'dead00000001', token: 'x', pid: await deadPid(), process_started_at: 'Thu Jan  1 00:00:00 1970', at: new Date().toISOString() })}\n`, 'utf8');
  const refused = await s.answer('Go on.');
  assert.match(refused.error?.message ?? '', new RegExp(`dispatch answer is refused: conversation ${record.conversation_id} is still reserved: run dead00000001 on lane other-lane left a turn unfinished; run \`.+ review-relay --root .+ --session other-lane --recover\` there\\. Nothing was recorded or started\\.`));
  const after = await s.record();
  assert.equal(after.gos.length, record.gos.length, 'no go was recorded');
  assert.equal(after.runs.length, record.runs.length, 'no run was recorded');
});

test('a terminal relay, in one pass or a loop, refuses a lane whose dispatched run died during an answer turn until that run is settled (pass 3, R3.1)', async (t) => {
  const s = await setup(t);
  const release = path.join(s.ws.tempDir, 'release-answer');
  const done = path.join(s.ws.tempDir, 'answer-finished');
  await s.standin.setScenario({
    codex: { version: '0.171.0', reviewTurns: [{ answer: { read: 'r', verdicts: [], findings: [], summary: 'Clean.' } }] },
    claude: { version: '2.1.330', builderTurns: [
      { actions: [startLane(s.ws, s.laneId), setHandoff('Ready.'), markReady()] },
      { waitFor: release, actions: [{ type: 'touch', path: done }] },
    ] },
  });
  await s.wait(s.runIdOf(await s.start()));
  const runId = s.runIdOf(await s.answer('Look at one more thing.'));
  let record;
  for (let index = 0; index < 100; index += 1) {
    record = await s.record();
    if (record.runs.at(-1).turn?.pgid) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await waitForPromptRead(s, 'builder', 2);
  process.kill(record.runs.at(-1).runner.pid, 'SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const refusal = new RegExp(`Lane disp-lane's dispatched run ${runId} stopped without recording its end, so its turn may still be using the lane and its conversation; the relay refuses until that run is settled\\. Run \`.+ dispatch recover --root .+ --session disp-lane\`, which also settles the relay inside that run\\.`);
  const onePass = await s.cli(['review-relay', '--root', s.ws.rootDir, '--session', s.laneId, '--reviewer-model', 'gpt-6.2-astra', '--one-pass']);
  assert.match(onePass.error?.message ?? '', refusal);
  const loop = await s.cli(['review-relay', '--root', s.ws.rootDir, '--session', s.laneId, '--reviewer-model', 'gpt-6.2-astra', '--conversation-closed']);
  assert.match(loop.error?.message ?? '', refusal);
  const recoverOnly = await s.cli(['review-relay', '--root', s.ws.rootDir, '--session', s.laneId, '--recover']);
  assert.match(recoverOnly.error?.message ?? '', refusal);
  assert.equal(JSON.parse(await readFile(path.join(s.lane.laneDir, 'relay.lock'), 'utf8')).run_id, runId, 'the dead run\'s relay lock wasn\'t taken over');
  assert.equal((await s.standin.calls()).filter((call) => call.kind === 'review').length, 0, 'no reviewer turn started');
  // A relay elsewhere whose mark names this conversation can't take its lock either.
  const { acquireConversationLock, createProcessTable } = await import('../relay-state.js');
  await assert.rejects(
    acquireConversationLock({ conversationId: record.conversation_id, rootDir: s.ws.rootDir, laneId: 'other-lane', runId: 'beef00000002', token: 'y', table: createProcessTable(), userInfo: { homedir: s.home } }),
    new RegExp(`Conversation ${record.conversation_id} is still reserved: dispatched run ${runId} on lane disp-lane hasn't recorded its end; run \`.+ dispatch recover --root .+ --session disp-lane\` there`),
  );
  await writeFile(release, 'go', 'utf8');
  for (let index = 0; index < 100 && !existsSync(done); index += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  await new Promise((resolve) => setTimeout(resolve, 300));
  const settled = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.equal(settled.code, 0, settled.out);
  assert.match(settled.out, new RegExp(`Run ${runId} on lane disp-lane stopped: the run's process stopped during its answer turn`));
  const relayed = await s.cli(['review-relay', '--root', s.ws.rootDir, '--session', s.laneId, '--reviewer-model', 'gpt-6.2-astra', '--one-pass']);
  assert.equal(relayed.error, null, relayed.error?.message);
  assert.match(relayed.out, /Took over lane disp-lane's relay lock from run [0-9a-f]{12}, whose process is gone\./);
  assert.match(relayed.out, /Pass 1 recorded \(no findings\)/);
});

test('a turn recorded without its process stays reserved while a process carries its id, and the owner settles it by naming the turn (pass 2, R2.2)', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)] }, { lastText: 'Answered.' }] } });
  await s.wait(s.runIdOf(await s.start()));
  const pid = await deadPid();
  const record = await s.record();
  const run = { id: 'feed00000001', go_id: record.gos[0].id, recorded_at: new Date().toISOString(), started_at: new Date().toISOString(), runner: { pid, process_started_at: 'Thu Jan  1 00:00:00 1970' }, step: 'builder-turn', turn: { id: 'beef00000001', kind: 'answer', pid: null, pgid: null, process_started_at: null, prompt_sent: false, started_at: new Date().toISOString(), ended: null }, turns: [], stops: [], ended: null };
  await saveDispatchRecord(s.ws.rootDir, s.laneId, { ...record, runs: [...record.runs, run] });
  const recover = (extra = []) => s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId, ...extra]);
  const first = await recover();
  assert.equal(first.code, 1);
  assert.match(first.out, /its answer turn beef00000001, .* was never recorded with its process, so its prompt was never sent and no model turn ran\. No running process carries its id, but a program it started that shows no environment can't be ruled out\. The lane stays reserved until you settle that turn: `.+ dispatch recover --root .+ --session disp-lane --settle beef00000001`/);
  // A process carrying the turn's id keeps it reserved, even with the owner's settle.
  const { spawn } = await import('node:child_process');
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { env: { ...process.env, VIBECOMPASS_DISPATCH_TURN: 'feed00000001/beef00000001' }, stdio: 'ignore' });
  t.after(() => { try { holder.kill('SIGKILL'); } catch {} });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const held = await recover(['--settle', 'beef00000001']);
  assert.equal(held.code, 1);
  assert.match(held.out, new RegExp(`was never recorded with its process, so its prompt was never sent and no model turn ran, and a process shows its marker \\(VIBECOMPASS_DISPATCH_TURN=feed00000001/beef00000001\\) in its environment: ${holder.pid} .*\\. The lane stays reserved, and nothing sends a signal: let those processes finish, or stop any you know to be this turn's, then run \`[^\`]+ dispatch recover `));
  holder.kill('SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await recover(['--settle', 'aaaa00000000'])).code, 1, 'settling another turn settles nothing');
  const settled = await recover(['--settle', 'beef00000001']);
  assert.equal(settled.code, 0, settled.out);
  assert.match(settled.out, /Run feed00000001 on lane disp-lane stopped: the run's process stopped during its answer turn, whose process group has ended \(no process carries its id, and the owner settled it\); the turn got no prompt, so no model turn ran/);
  assert.equal((await s.record()).runs.find((item) => item.id === 'feed00000001').turn.ended.how, 'prompt never sent; settled by the owner');
  const next = await s.answer('Carry on.');
  await s.wait(s.runIdOf(next));
});

/** The real process table, with rows added and signals counted, never sent. */
async function tableWith({ extra = [], environments = true } = {}) {
  const { createProcessTable } = await import('../relay-state.js');
  const real = createProcessTable();
  const table = {
    signals: [],
    list: async () => [...(await real.list()), ...extra.map(({ env, ...row }) => row)],
    listParents: () => real.listParents(),
    killGroup: (pgid, signal) => {
      table.signals.push([pgid, signal]);
      return true;
    },
  };
  if (environments) table.listEnvironments = async () => [...(await real.listEnvironments()), ...extra.map(({ env, command, ...row }) => ({ ...row, text: env ? `${command} ${env}` : command }))];
  return table;
}

/** Output with the memory root and the command's spelling as placeholders. */
function placeholders(s, text) {
  return text.split(realpathSync(s.ws.rootDir)).join('<root>').split(s.ws.rootDir).join('<root>').replace(/`[^`\n]*?(?= (?:review-relay|dispatch recover) --root)/g, '`<cli>').trim();
}

test('the relay inside a run left a turn recorded without its process, held only by a process that names its marker in its arguments: recovery waits and offers no stop (REL5 pass 2, R1.1)', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)] }] } });
  await s.wait(s.runIdOf(await s.start()));
  const record = await s.record();
  const at = new Date().toISOString();
  const run = { id: 'feed00000002', go_id: record.gos[0].id, recorded_at: at, started_at: at, runner: { pid: await deadPid(), process_started_at: 'Thu Jan  1 00:00:00 1970' }, step: 'relay', turn: { id: 'beef00000002', kind: 'answer', pid: 999_995, pgid: 999_995, process_started_at: 'Fri Dec 31 23:59:59 2099', prompt_sent: true, started_at: at, ended: { at, how: 'exited' } }, turns: [], stops: [], ended: null };
  await saveDispatchRecord(s.ws.rootDir, s.laneId, { ...record, runs: [...record.runs, run] });
  const relayTurn = { id: 'cafe00000001', role: 'reviewer', pass: 1, pid: null, pgid: null, process_started_at: null, prompt_sent: false, started_at: at, ended: null };
  const { emptyRelayState, saveRelayState } = await import('../relay-state.js');
  await saveRelayState(s.lane.laneDir, { ...emptyRelayState(s.laneId), run: { id: 'relay-run', go: { kind: 'normal', ceiling: 3, mode: 'auto', dispatch_run: run.id }, stopped: null }, step: 'reviewer-turn', turn: relayTurn });
  const argOnly = { pid: 999_994, pgid: 999_994, startedAt: 'Fri Dec 31 23:59:59 2099', command: 'sh -c tail -f build.log VIBECOMPASS_RELAY_TURN_ID=cafe00000001' };
  const table = await tableWith({ extra: [argOnly] });
  const result = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId], { runtime: { relayProcessTable: table } });
  assert.equal(result.code, 1, result.error?.message);
  assert.equal(placeholders(s, result.out), `run feed00000002 on lane disp-lane stopped without recording its end, and the relay inside it left its reviewer turn cafe00000001 for pass 1 recorded without its process, so that turn's prompt was never sent and no model turn ran, and a process names its marker (VIBECOMPASS_RELAY_TURN_ID=cafe00000001) where its environment can't be told from its arguments, or changed between two reads of the process table, so it isn't taken for the turn's: 999994 ${argOnly.command}. The lane and its conversation stay reserved, and nothing sends a signal: wait until that process is gone, then run \`<cli> dispatch recover --root <root> --session disp-lane\`.`);
  assert.deepEqual(table.signals, []);
  // One shown in its environment is named as such, and stopped only by an owner who knows it to be the turn's.
  const shown = await tableWith({ extra: [{ ...argOnly, command: 'node build.js', env: 'HOME=/h VIBECOMPASS_RELAY_TURN_ID=cafe00000001' }] });
  const held = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId], { runtime: { relayProcessTable: shown } });
  assert.match(placeholders(s, held.out), /and a process shows its marker \(VIBECOMPASS_RELAY_TURN_ID=cafe00000001\) in its environment: 999994 node build\.js\. The lane and its conversation stay reserved, and nothing sends a signal: let those processes finish, or stop any you know to be this turn's, then run `<cli> dispatch recover --root <root> --session disp-lane`\.$/);
  // A table without environments: recover again once it can be read.
  const blind = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', s.laneId], { runtime: { relayProcessTable: await tableWith({ environments: false }) } });
  assert.match(placeholders(s, blind.out), /and the processes carrying its id couldn't be looked for \(this process table shows no environments\)\. The lane and its conversation stay reserved, and nothing sends a signal: run `<cli> dispatch recover --root <root> --session disp-lane` once the process table can be read\.$/);
});

test('the builder\'s live turn with a process table that shows no environments: the stop keeps the lane reserved and says to recover once the table can be read (REL5 pass 2, R2.1)', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)] }] } });
  // The run in this process, with the table injected, as its runner would run it.
  const runId = 'abcdefabcd01';
  const goId = '0123456789ac';
  const token = 'e'.repeat(32);
  const scratch = path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'runs', runId);
  await mkdir(scratch, { recursive: true });
  await writeFile(path.join(scratch, 'prompt.txt'), PROMPT, 'utf8');
  const go = { id: goId, at: new Date().toISOString(), kind: 'lane', lane: s.laneId, run_id: runId, builder_conversation: 'bb11cc22-3333-4444-8555-666677778889', options: { mode: 'auto', reviewer: null, reviewer_model: null, close: false, allow: [], builder_timeout_minutes: 1 }, prompt: { file: s.promptPath, sha256: digestOf(PROMPT), bytes: PROMPT.length }, ceiling: null, conversation: null };
  await saveDispatchRecord(s.ws.rootDir, s.laneId, { format: 1, lane: s.laneId, conversation_id: go.builder_conversation, mode: 'auto', gos: [go], runs: [{ id: runId, go_id: goId, recorded_at: go.at, started_at: null, runner: { pid: process.pid, process_started_at: null }, step: 'starting', turn: null, turns: [], stops: [], ended: null }] });
  await writeFile(path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'lock.json'), JSON.stringify({ lane: s.laneId, run_id: runId, token, pid: process.pid, process_started_at: null }), 'utf8');
  const table = await tableWith({ environments: false });
  const code = await runDispatchedRun({ rootDir: s.ws.rootDir, laneId: s.laneId, runId, token, lockHome: s.home }, { env: s.standin.env, table });
  assert.equal(code, 1);
  // The run's process here is this test's: record it gone, as a runner is once it exits, so the wait renders the stop.
  const gone = await deadPid();
  const after = await s.record();
  await saveDispatchRecord(s.ws.rootDir, s.laneId, { ...after, runs: after.runs.map((item) => ({ ...item, runner: { pid: gone, process_started_at: 'Thu Jan  1 00:00:00 1970' } })) });
  const lockPath = path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'lock.json');
  if (existsSync(lockPath)) await writeFile(lockPath, JSON.stringify({ ...JSON.parse(await readFile(lockPath, 'utf8')), pid: gone, process_started_at: 'Thu Jan  1 00:00:00 1970' }), 'utf8');
  const stop = await s.wait(runId);
  assert.equal(stop.code, 0, stop.out);
  const recover = '`<cli> dispatch recover --root <root> --session disp-lane`';
  const lines = placeholders(s, stop.out).split('\n');
  const first = lines.findIndex((line) => line.startsWith(`Run ${runId} `));
  assert.equal(lines.slice(first, first + 5).join('\n'), [
    `Run ${runId} on lane disp-lane stopped: the builder's turn may not be over: its process group has ended, but the processes carrying its marker couldn't be looked for (this process table shows no environments). The run sends no signal outside the turn's group. The lane and conversation stay reserved; run ${recover} once the process table can be read.`,
    'Open findings:',
    '- none',
    'Choices:',
    `- settle it: ${recover}, then give a new go`,
  ].join('\n'));
  assert.doesNotMatch(stop.out, /undefined/);
  const run = (await s.record()).runs.at(-1);
  assert.equal(run.turn.ended, null, 'the turn stays unfinished');
  assert.deepEqual(table.signals, [], 'nothing signals a group seen gone');
});

test('a go refuses a lane where a terminal one-pass relay died with its reviewer still reading, until the relay\'s recovery settles that turn (pass 4, R4.1)', async (t) => {
  const s = await setup(t);
  const release = path.join(s.ws.tempDir, 'release-review');
  await s.standin.setScenario({
    codex: { version: '0.171.0', reviewTurns: [{ waitFor: release, answer: { read: 'r', verdicts: [], findings: [], summary: 'Clean.' } }] },
    claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId), setHandoff('Ready.'), markReady()] }, { lastText: 'Changed it.' }] },
  });
  await s.wait(s.runIdOf(await s.start()));
  // A relay in a terminal, in its own process, so it can die mid-review.
  const { spawn } = await import('node:child_process');
  const relayProcess = spawn(process.execPath, [CLI_PATH, 'review-relay', '--root', s.ws.rootDir, '--session', s.laneId, '--reviewer-model', 'gpt-6.2-astra', '--one-pass'], { env: s.standin.env, cwd: s.ws.tempDir, stdio: 'ignore' });
  t.after(() => { try { relayProcess.kill('SIGKILL'); } catch {} });
  const relayPath = path.join(s.lane.laneDir, 'relay.json');
  let relay = null;
  for (let index = 0; index < 300; index += 1) {
    relay = existsSync(relayPath) ? JSON.parse(await readFile(relayPath, 'utf8')) : null;
    if (relay?.turn?.role === 'reviewer' && relay.turn.pgid && !relay.turn.ended) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(relay?.turn?.role, 'reviewer', 'the terminal relay\'s reviewer turn started');
  await waitForPromptRead(s, 'review', 1);
  relayProcess.kill('SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const before = await s.record();
  const refused = await s.answer('Change the work.');
  assert.match(refused.error?.message ?? '', new RegExp(`dispatch answer is refused: a review relay \\(run ${relay.run.id}\\) stopped with its reviewer turn for pass 1 unfinished, so that turn may still be reading the work\\. Let that turn end, then run \`.+ review-relay --root .+ --session disp-lane --recover\`, which settles it without a signal, and give the go again\\. Nothing was recorded or started\\.`));
  const after = await s.record();
  assert.equal(after.gos.length, before.gos.length, 'no go was recorded');
  assert.equal(after.runs.length, before.runs.length, 'no run was recorded');
  assert.equal((await s.standin.calls()).filter((call) => call.kind === 'builder').length, 1, 'no builder turn started');
  // The reviewer finishes; the relay's own recovery settles its turn; the go goes.
  await writeFile(release, 'go', 'utf8');
  let settledTurn = null;
  for (let index = 0; index < 50; index += 1) {
    await s.cli(['review-relay', '--root', s.ws.rootDir, '--session', s.laneId, '--recover']);
    settledTurn = JSON.parse(await readFile(relayPath, 'utf8')).turn;
    if (settledTurn.ended) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.ok(settledTurn?.ended, 'the relay\'s recovery settled the reviewer turn once it ended');
  const stop = await s.wait(s.runIdOf(await s.answer('Change the work.')));
  assert.match(stop.out, /The builder's last message:\nChanged it\./);
});

test('a dispatched run keeps its conversation lock while its lane folder isn\'t there: before a lane start\'s first turn opens the lane, and after a close go\'s turn removes it (pass 4, R4.2)', async (t) => {
  const { acquireConversationLock, createProcessTable } = await import('../relay-state.js');
  const takeFromAnotherLane = (s, conversationId, runId) => acquireConversationLock({ conversationId, rootDir: s.ws.rootDir, laneId: 'other-lane', runId, token: 'z', table: createProcessTable(), userInfo: { homedir: s.home } });
  const waitForTurn = async (s, runId) => {
    for (let index = 0; index < 200; index += 1) {
      const run = (await s.record()).runs.find((item) => item.id === runId);
      if (run?.turn?.pgid) return run;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`run ${runId}'s turn never started`);
  };

  // Before the lane exists: a lane start's first turn, its runner gone.
  const s = await setup(t);
  const releaseStart = path.join(s.ws.tempDir, 'release-start');
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ waitFor: releaseStart, actions: [startLane(s.ws, s.laneId)] }] } });
  const startRun = s.runIdOf(await s.start());
  const startTurn = await waitForTurn(s, startRun);
  await waitForPromptRead(s, 'builder', 1);
  process.kill(startTurn.runner.pid, 'SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(existsSync(s.lane.laneDir), false, 'the lane isn\'t open yet');
  const conversationId = (await s.record()).conversation_id;
  await assert.rejects(takeFromAnotherLane(s, conversationId, 'beef00000003'), new RegExp(`Conversation ${conversationId} is still reserved: dispatched run ${startRun} on lane disp-lane hasn't recorded its end; run \`.+ dispatch recover --root .+ --session disp-lane\` there`));
  await writeFile(releaseStart, 'go', 'utf8');
  for (let index = 0; index < 200 && !existsSync(path.join(s.lane.laneDir, 'session.yaml')); index += 1) await new Promise((resolve) => setTimeout(resolve, 50));

  // After the lane is gone: a close go's turn that closed it and runs on.
  const { s: c, runId: cleanRun } = await laneToCleanPass(t, { laneId: 'close-lane' });
  assert.ok(cleanRun);
  const releaseClose = path.join(c.ws.tempDir, 'release-close');
  await c.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [closeSession(c.ws, 'close-lane'), { type: 'wait-for', path: releaseClose }], lastText: 'Closed.' }] } });
  const closeRun = c.runIdOf(await c.answer('Close the lane.', ['--close']));
  const closing = await waitForTurn(c, closeRun);
  for (let index = 0; index < 200 && existsSync(c.lane.laneDir); index += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(existsSync(c.lane.laneDir), false, 'the close go\'s turn closed the lane');
  process.kill(closing.runner.pid, 'SIGKILL');
  await new Promise((resolve) => setTimeout(resolve, 300));
  const closeConversation = (await c.record()).conversation_id;
  await assert.rejects(takeFromAnotherLane(c, closeConversation, 'beef00000004'), new RegExp(`Conversation ${closeConversation} is still reserved: dispatched run ${closeRun} on lane close-lane hasn't recorded its end`));
  // Once the turn ends and recovery records the run's end, the lock can go.
  await writeFile(releaseClose, 'go', 'utf8');
  let settled = null;
  for (let index = 0; index < 50; index += 1) {
    settled = await c.cli(['dispatch', 'recover', '--root', c.ws.rootDir, '--session', 'close-lane']);
    if (settled.code === 0) break;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  assert.equal(settled.code, 0, settled.out);
  const taken = await takeFromAnotherLane(c, closeConversation, 'beef00000004');
  assert.match(taken.tookOver.reason, /lane close-lane has closed/);
});

test('the wait prints a run\'s stop once the run has let its locks go, so a go given on the stop isn\'t refused as live', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)], lastText: 'Opened.' }, { lastText: 'Next done.' }] } });
  const runId = s.runIdOf(await s.start());
  await s.wait(runId);
  // As if the run had recorded its end and still held the dispatch lock: a
  // live holder (this process) naming that run, let go after 600 ms.
  const { createProcessTable, processStartTime } = await import('../relay-state.js');
  const { rm } = await import('node:fs/promises');
  const lockPath = path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'lock.json');
  await writeFile(lockPath, `${JSON.stringify({ lane: s.laneId, run_id: runId, token: 't', pid: process.pid, process_started_at: await processStartTime(createProcessTable(), process.pid), at: new Date().toISOString() })}\n`, 'utf8');
  const timer = setTimeout(() => { rm(lockPath, { force: true }); }, 600);
  t.after(() => clearTimeout(timer));
  const started = Date.now();
  const stop = await s.wait(runId);
  assert.ok(Date.now() - started >= 500, `the wait printed after ${Date.now() - started} ms, while the run still held its lock`);
  assert.match(stop.out, /The builder's last message:\nOpened\./);
  assert.equal(existsSync(lockPath), false);
  const next = await s.answer('Next.');
  assert.equal(next.error, null, next.error?.message);
  await s.wait(s.runIdOf(next));
});

test('a close go\'s run that dies after its turn closed the lane: recovery records the closure and its note and offers no go, and an answer or a lane start that recovers it sees a closed lane (pass 5, R5.1)', async (t) => {
  const { readClosedMark } = await import('../dispatch-state.js');
  const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // The close go's turn runs close-session, then goes on until released; its
  // runner is killed once the lane is closed, and the turn then ends.
  const closeAndDie = async (laneId) => {
    const { s } = await laneToCleanPass(t, { laneId });
    const release = path.join(s.ws.tempDir, 'release-close');
    const done = path.join(s.ws.tempDir, 'close-turn-done');
    await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [closeSession(s.ws, laneId), { type: 'wait-for', path: release }, { type: 'touch', path: done }], lastText: 'Closed.' }] } });
    const closeRun = s.runIdOf(await s.answer('Close the lane.', ['--close']));
    let run;
    for (let index = 0; index < 200; index += 1) {
      run = (await s.record()).runs.find((item) => item.id === closeRun);
      if (run?.turn?.pgid && !existsSync(s.lane.laneDir)) break;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(existsSync(s.lane.laneDir), false, 'the close go\'s turn closed the lane');
    const note = (await readClosedMark(s.ws.rootDir, laneId))?.note;
    assert.match(note ?? '', /^sessions\/\d{4}-\d\d-\d\d-\d+-dispatched-lane\.md$/);
    process.kill(run.runner.pid, 'SIGKILL');
    await writeFile(release, 'go', 'utf8');
    for (let index = 0; index < 200 && !existsSync(done); index += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { s, closeRun, note };
  };
  const closedText = (laneId, runId, note) => new RegExp(`Run ${runId} on lane ${laneId} stopped: the run's process stopped .*\\. Lane ${laneId} closed in the close go's turn; its note is ${escapeRe(note)}\\. Recovery recorded the run's end; the lane is closed, so no go continues it\\.`);

  // dispatch recover: the closure, its note in the history, and the state gone.
  const { s, closeRun, note } = await closeAndDie('close-lane');
  const recovered = await s.cli(['dispatch', 'recover', '--root', s.ws.rootDir, '--session', 'close-lane']);
  assert.equal(recovered.code, 0, recovered.out);
  assert.match(recovered.out, closedText('close-lane', closeRun, note));
  assert.doesNotMatch(recovered.out, /a new go continues/);
  assert.match(recovered.out, /Removed closed lane close-lane's dispatch state; its runs are in the history\./);
  assert.equal(existsSync(path.join(s.ws.rootDir, 'state', 'dispatch', 'close-lane')), false);
  const [entry, ...more] = await readRunHistory(s.ws.rootDir, closeRun);
  assert.equal(more.length, 0);
  assert.equal(entry.note, note);
  assert.equal(entry.stop, 'interrupted');
  assert.match((await s.wait(closeRun)).out, closedText('close-lane', closeRun, note));

  // An answer go whose own admission recovers the run is refused: no turn
  // reaches the closed lane's conversation.
  const { s: a, closeRun: answerCloseRun, note: answerNote } = await closeAndDie('answer-lane');
  const buildersBefore = (await a.standin.calls()).filter((call) => call.kind === 'builder').length;
  const refused = await a.answer('One more thing.');
  assert.match(refused.error?.message ?? '', new RegExp(`^dispatch answer is refused: lane answer-lane closed in its close go's turn; its note is ${escapeRe(answerNote)}, so its builder conversation takes no answer\\. A new lane starts with dispatch start\\. Nothing was recorded or started\\.$`));
  assert.match(refused.out, closedText('answer-lane', answerCloseRun, answerNote));
  assert.equal((await a.standin.calls()).filter((call) => call.kind === 'builder').length, buildersBefore, 'no turn ran');
  assert.equal((await readRunHistory(a.ws.rootDir, answerCloseRun))[0].note, answerNote);
  assert.equal(existsSync(path.join(a.ws.rootDir, 'state', 'dispatch', 'answer-lane')), false);
  assert.match((await a.answer('Still there?')).error?.message ?? '', /lane answer-lane has no dispatched builder conversation/);

  // A lane start under the closed lane's id, whose admission recovers the
  // run, starts from a fresh record, not the closed lane's.
  const { s: n, closeRun: startCloseRun, note: startNote } = await closeAndDie('again-lane');
  const oldConversation = (await n.record()).conversation_id;
  await n.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(n.ws, 'again-lane')], lastText: 'Opened again.' }] } });
  const restarted = await n.start();
  const restartRun = n.runIdOf(restarted);
  assert.match(restarted.out, closedText('again-lane', startCloseRun, startNote));
  const fresh = await n.record();
  assert.equal(fresh.gos.length, 1);
  assert.equal(fresh.runs[0].id, restartRun);
  assert.notEqual(fresh.conversation_id, oldConversation);
  assert.equal((await readRunHistory(n.ws.rootDir, startCloseRun))[0].note, startNote);
  await n.wait(restartRun);
});

test('the wait\'s --timeout bounds the grace given a run that recorded its end and still holds its lock (pass 5, R5.2)', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)], lastText: 'Opened.' }] } });
  const runId = s.runIdOf(await s.start());
  await s.wait(runId);
  // A live holder (this process) naming the ended run, kept through the wait.
  const { createProcessTable, processStartTime } = await import('../relay-state.js');
  const { rm } = await import('node:fs/promises');
  const lockPath = path.join(s.ws.rootDir, 'state', 'dispatch', s.laneId, 'lock.json');
  await writeFile(lockPath, `${JSON.stringify({ lane: s.laneId, run_id: runId, token: 't', pid: process.pid, process_started_at: await processStartTime(createProcessTable(), process.pid), at: new Date().toISOString() })}\n`, 'utf8');
  t.after(() => rm(lockPath, { force: true }));
  const started = Date.now();
  const stop = await s.cli(['dispatch', 'wait', runId, '--root', s.ws.rootDir, '--timeout', '0.02']);
  const took = Date.now() - started;
  assert.ok(took >= 1000 && took < 5000, `a 1.2 s --timeout returned after ${took} ms`);
  assert.match(stop.out, /The builder's last message:\nOpened\./);
});

test('start-session reusing a lane id a dispatched close go closed takes the old lane\'s dispatch state first, so no answer reaches its conversation, and is refused while the close go\'s run still holds it (pass 6, R6.1)', async (t) => {
  const reopen = (s, laneId) => s.cli(['start-session', '--root', s.ws.rootDir, '--id', laneId, '--working-on', `Work in ${laneId} again.`, '--no-brief']);
  const stateDir = (s, laneId) => path.join(s.ws.rootDir, 'state', 'dispatch', laneId);

  // A successful close, then the id reopened by hand before any other dispatch command.
  const { s } = await laneToCleanPass(t, { laneId: 'reuse-lane' });
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [closeSession(s.ws, 'reuse-lane')], lastText: 'Closed.' }] } });
  const closeRun = s.runIdOf(await s.answer('Close the lane.', ['--close']));
  assert.equal((await s.wait(closeRun)).code, 0);
  assert.ok(existsSync(path.join(stateDir(s, 'reuse-lane'), 'closed.json')), 'the closed lane\'s state waits for the next dispatch command');
  const runIds = (await s.record()).runs.map((run) => run.id);
  const reopened = await reopen(s, 'reuse-lane');
  assert.equal(reopened.error, null, reopened.error?.message);
  assert.ok(existsSync(path.join(s.lane.laneDir, 'session.yaml')), 'the new lane is open');
  assert.equal(existsSync(stateDir(s, 'reuse-lane')), false, 'the old lane\'s dispatch state went first');
  for (const runId of runIds) assert.equal((await readRunHistory(s.ws.rootDir, runId)).length, 1, `run ${runId} is in the history`);
  const buildersBefore = (await s.standin.calls()).filter((call) => call.kind === 'builder').length;
  const refused = await s.answer('Instructions for the new lane.');
  assert.match(refused.error?.message ?? '', /dispatch answer is refused: lane reuse-lane has no dispatched builder conversation/);
  assert.equal((await s.standin.calls()).filter((call) => call.kind === 'builder').length, buildersBefore, 'nothing reached the old conversation');

  // While the close go's run is still going after close-session, the id isn't reopened.
  const { s: l } = await laneToCleanPass(t, { laneId: 'live-lane' });
  const release = path.join(l.ws.tempDir, 'release-close');
  await l.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [closeSession(l.ws, 'live-lane'), { type: 'wait-for', path: release }], lastText: 'Closed.' }] } });
  const liveRun = l.runIdOf(await l.answer('Close the lane.', ['--close']));
  for (let index = 0; index < 200 && existsSync(l.lane.laneDir); index += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(existsSync(l.lane.laneDir), false, 'the close go\'s turn closed the lane');
  const early = await reopen(l, 'live-lane');
  assert.match(early.error?.message ?? '', new RegExp(`^start-session is refused: lane live-lane was closed by a dispatched close go \\(run ${liveRun}\\), and its dispatch state can't go yet: its run ${liveRun} hasn't recorded its end\\. A new lane under this id would inherit its builder conversation\\. Wait for that run's stop, or run \`.+ dispatch recover --root .+ --session live-lane\` once its process is gone, then start the lane again\\.$`));
  assert.equal(existsSync(l.lane.laneDir), false, 'nothing was opened');
  await writeFile(release, 'go', 'utf8');
  assert.equal((await l.wait(liveRun)).code, 0);
  const later = await reopen(l, 'live-lane');
  assert.equal(later.error, null, later.error?.message);
  assert.equal(existsSync(stateDir(l, 'live-lane')), false);
});

test('start-session can\'t take the id of a dispatched lane start whose builder hasn\'t opened the lane: only a live turn of its run opens it (pass 7, R7.1)', async (t) => {
  const byHand = (s, env = s.standin.env) => s.cli(['start-session', '--root', s.ws.rootDir, '--id', s.laneId, '--working-on', 'Opened by hand.', '--no-brief'], { env });
  const opened = (s) => existsSync(path.join(s.lane.laneDir, 'session.yaml'));

  // While the lane start's first turn runs, before it opens the lane.
  const s = await setup(t);
  const release = path.join(s.ws.tempDir, 'release-open');
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ waitFor: release, actions: [startLane(s.ws, s.laneId)], lastText: 'Opened.' }] } });
  const runId = s.runIdOf(await s.start());
  let run;
  for (let index = 0; index < 200; index += 1) {
    run = (await s.record()).runs[0];
    if (run.turn?.pid && run.turn.process_started_at) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const refused = await byHand(s);
  assert.match(refused.error?.message ?? '', new RegExp(`^start-session is refused: lane id disp-lane belongs to a dispatched lane start whose builder conversation opens the lane, and its run ${runId} hasn't recorded its end\\. Only that builder's turn opens it, so the lane keeps its gos and conversation: wait for the run's stop, then answer the builder with \`dispatch answer\` or give a new \`dispatch start\`, or start the lane under another id\\.$`));
  assert.equal(opened(s), false, 'nothing was opened');
  // The turn's marker, from a process outside the turn, isn't the turn.
  const marked = await byHand(s, { ...s.standin.env, VIBECOMPASS_DISPATCH_TURN: `${runId}/${run.turn.id}` });
  assert.match(marked.error?.message ?? '', new RegExp(`^start-session is refused: lane id disp-lane belongs to a dispatched lane start, and this process's chain of parents doesn't reach the turn's process ${run.turn.pid}, so this isn't run ${runId}'s turn\\.`));
  assert.equal(opened(s), false);
  await writeFile(release, 'go', 'utf8');
  const stop = await s.wait(runId);
  assert.match(stop.out, /The builder's last message:\nOpened\./);
  assert.ok(opened(s), 'the dispatched turn opened the lane');
  assert.equal((await s.standin.calls()).find((call) => call.action === 'run' && call.argv[1] === 'start-session').status, 0);

  // After a lane start whose first turn opened no lane: still the dispatch's
  // id, and an answer's turn opens it in the same conversation.
  const n = await setup(t, { laneId: 'late-lane' });
  await n.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ lastText: 'Which plan?' }, { actions: [startLane(n.ws, 'late-lane')], lastText: 'Opened now.' }] } });
  const firstRun = n.runIdOf(await n.start());
  assert.match((await n.wait(firstRun)).out, /the first turn ended with lane late-lane not open/);
  const late = await byHand(n);
  assert.match(late.error?.message ?? '', new RegExp(`^start-session is refused: lane id late-lane belongs to a dispatched lane start whose builder conversation opens the lane, and its last run, ${firstRun}, stopped \\(lane\\) with the lane unopened\\. Only that builder's turn opens it, so the lane keeps its gos and conversation: answer the builder`));
  assert.equal(opened(n), false);
  const conversation = (await n.record()).conversation_id;
  const answerRun = n.runIdOf(await n.answer('Use the plan in the prompt, and open the lane.'));
  assert.match((await n.wait(answerRun)).out, /The builder's last message:\nOpened now\./);
  assert.ok(opened(n), 'the answer\'s turn opened the lane');
  assert.equal((await n.record()).conversation_id, conversation);
});

test('the wait exits 1 only when it has no recorded stop to print: a run whose process died without one, a run never handed over, an unknown run; 2 at its own --timeout (D-427 item 6)', async (t) => {
  const s = await setup(t);
  await s.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(s.ws, s.laneId)], lastText: 'Opened.' }] } });
  const ended = s.runIdOf(await s.start());
  assert.equal((await s.wait(ended)).code, 0);
  const record = await s.record();
  const at = new Date().toISOString();
  const old = new Date(Date.now() - 10 * 60_000).toISOString();
  const crashed = { id: 'dead00000a01', go_id: record.gos[0].id, recorded_at: at, started_at: at, runner: { pid: await deadPid(), process_started_at: 'Thu Jan  1 00:00:00 1970' }, step: 'running', turn: null, turns: [], stops: [], ended: null };
  const neverHanded = { id: 'dead00000a02', go_id: record.gos[0].id, recorded_at: old, started_at: null, runner: null, step: 'starting', turn: null, turns: [], stops: [], ended: null };
  await saveDispatchRecord(s.ws.rootDir, s.laneId, { ...record, runs: [...record.runs, crashed, neverHanded] });
  const crash = await s.wait(crashed.id);
  assert.equal(crash.code, 1, crash.out);
  assert.match(crash.out, /stopped without recording a stop: its process \(\d+\) is gone/);
  const handover = await s.wait(neverHanded.id);
  assert.equal(handover.code, 1, handover.out);
  assert.match(handover.out, /was recorded but never handed over to its process/);
  const unknown = await s.wait('0123456789ab');
  assert.match(unknown.error?.message ?? '', /No dispatched run 0123456789ab/);

  // A live run past the wait's own --timeout: 2.
  const live = { id: 'beef00000a03', go_id: record.gos[0].id, recorded_at: at, started_at: at, runner: { pid: process.pid, process_started_at: null }, step: 'running', turn: null, turns: [], stops: [], ended: null };
  const current = await s.record();
  await saveDispatchRecord(s.ws.rootDir, s.laneId, { ...current, runs: [...current.runs, live] });
  const timedOut = await s.cli(['dispatch', 'wait', live.id, '--root', s.ws.rootDir, '--timeout', '0.01']);
  assert.equal(timedOut.code, 2, timedOut.out);
  assert.match(timedOut.out, /the wait stopped at its --timeout/);
});

// PM15 (D-429): one pass past the cap through the dispatch, in one go.

const CAP_OF_ONE = ['check: block', 'round_cap: 1'];
const CONFIRM_R11_AND_A_NIT = { read: 'response 1 and the fix', verdicts: [{ id: 'R1.1', status: 'confirmed', severity: 'P2', reason: 'fixed', evidence: [] }], findings: [{ severity: 'P3', finding: 'the comment above the answer is stale', evidence: ['src/index.js:1'] }], summary: 'One nit.' };
const PAST_CAP_ARGS = ['--past-cap', '--reviewer', 'codex', '--reviewer-model', 'gpt-6.2-astra'];
const PAST_CAP_GO = /^- one more pass past the cap, in one go: `.+ dispatch answer --root .+ --session disp-lane --text '<your answer>' --past-cap --reviewer codex --reviewer-model gpt-6.2-astra`$/m;

function choicesOf(text) {
  return text.slice(text.indexOf('Choices:')).split('\n').filter((line) => line.startsWith('- '));
}

function reviewCalls(s) {
  return s.standin.calls().then((calls) => calls.filter((call) => call.kind === 'review').length);
}

function answerR11WithoutMark(ws) {
  return respondR11(ws).filter((action) => action.type !== 'mark-ready');
}

function respondR21() {
  return [
    { type: 'append-review-log', lines: ['- response 2 | 2026-11-29 22:30 -08:00 | Claude Opus 5.5', '  - R2.1 | P3 | accepted | removed the comment'] },
    { type: 'mark-ready' },
  ];
}

/**
 * A lane started with a reviewer in a root whose cap is 1: the first turn
 * marks, pass 1 opens R1.1, and the relayed builder turn is `relayed`; then
 * the `later` builder turns and the `reviews` after pass 1, in order.
 */
async function laneAtCapOfOne(t, { relayed, later = () => [], reviews = [] }) {
  const s = await setup(t, { review: CAP_OF_ONE });
  await s.standin.setScenario({
    codex: { version: '0.171.0', reviewTurns: [{ answer: ONE_FINDING, threadId: 'thread-c' }, ...reviews] },
    claude: { version: '2.1.330', builderTurns: [
      { hooksBefore: 3, actions: [startLane(s.ws, s.laneId), setHandoff('The answer is ready.'), markReady()], lastText: 'Marked.' },
      relayed(s.ws),
      ...later(s.ws),
    ] },
  });
  const runId = s.runIdOf(await s.start(['--reviewer', 'codex', '--reviewer-model', 'gpt-6.2-astra']));
  const stop = await s.wait(runId);
  return { s, runId, stop };
}

test('a builder\'s stop at the cap prints the go for one pass past it; that go\'s turn carries the fixed line, a turn without a new mark runs no pass, and a turn that marks gets one pass past the cap with its owner line, the builder\'s answer to it, and the cap stop again', async (t) => {
  const { s, stop } = await laneAtCapOfOne(t, {
    relayed: (ws) => ({ actions: answerR11WithoutMark(ws), lastText: 'R1.1 waits for the reviewer; the next pass runs past the cap.' }),
    later: () => [
      { actions: [], lastText: 'Should R1.1 be deferred instead?' },
      { actions: [markReady()], lastText: 'Marked for the pass past the cap.' },
      { actions: respondR21() },
    ],
    reviews: [{ answer: CONFIRM_R11_AND_A_NIT }],
  });
  // The builder answered pass 1 at the cap and didn't mark: the stop prints
  // the go first, and no relay command, since no mark waits.
  assert.match(stop.out, /stopped: the relay stopped: the builder's turn ended without a new ready-for-review mark\./);
  const stopChoices = choicesOf(stop.out);
  assert.match(stopChoices[0], PAST_CAP_GO);
  assert.match(stopChoices[1], /^- answer its question, one turn and a stop: /);
  assert.ok(stopChoices.every((choice) => !/ review-relay /.test(choice)), stop.out);

  // A past-cap go whose turn ends without a new mark: a question, no pass, and the go printed again.
  const unmarked = await s.wait(s.runIdOf(await s.answer('One more pass past the cap.', PAST_CAP_ARGS)));
  assert.match(unmarked.out, /stopped: the builder's turn ended without a new ready-for-review mark\./);
  assert.match(unmarked.out, /The builder's last message:\nShould R1\.1 be deferred instead\?/);
  assert.match(choicesOf(unmarked.out)[0], PAST_CAP_GO);
  assert.equal(await reviewCalls(s), 1, 'no pass ran');

  // The same go again, and this turn marks: one pass past the cap.
  const given = await s.answer('One more pass past the cap.', PAST_CAP_ARGS, { env: { ...s.standin.env, CLAUDE_CODE_SESSION_ID: PM_CONVERSATION } });
  const pastRun = s.runIdOf(given);
  assert.match(given.out, new RegExp(`^Dispatched run ${pastRun} on lane disp-lane: answer, mode auto, reviewer Codex \\(gpt-6.2-astra\\), one pass past the cap, text sha256 [0-9a-f]{64}, from conversation ${PM_CONVERSATION}\\.$`, 'm'));
  const pastStop = await s.wait(pastRun);
  assert.equal(pastStop.code, 0, pastStop.out);
  assert.match(pastStop.out, /stopped: the relay stopped: the lane has run 2 passes against a cap of 1: the next pass runs past the cap\./);
  // The cap stop after a mark: the go first, then the relay's own command, which works there because a mark waits.
  const capChoices = choicesOf(pastStop.out);
  assert.match(capChoices[0], PAST_CAP_GO);
  assert.match(capChoices[1], /^- or run the relay yourself for that pass, in your own terminal until it ends: `.+ review-relay --root .+ --session disp-lane --reviewer codex --reviewer-model gpt-6.2-astra --builder-mode auto --conversation-closed --past-cap`$/);
  assert.match(capChoices[2], /^- defer findings: /);
  assert.equal(capChoices[3], '- leave the lane open');

  const builders = (await s.standin.calls()).filter((call) => call.kind === 'builder');
  assert.equal(builders.length, 5);
  assert.equal(builders[3].prompt, `The owner answers:\n\nOne more pass past the cap.\n\n${PAST_CAP_FRAME_LINE}`, 'the fixed line follows the owner\'s text');
  assert.equal(builders[2].prompt, builders[3].prompt);
  assert.equal(builders[3].relayTurn, false);
  assert.match(builders[4].prompt, /^address review disp-lane\n\nThe review relay recorded pass 2 /, 'the builder answers the pass past the cap in the loop');
  assert.equal(builders[4].relayTurn, true);
  assert.equal(await reviewCalls(s), 2, 'exactly one pass past the cap');

  // The pass, and the owner line the relay writes in the same write, in its own --past-cap words.
  const wip = await readFile(path.join(s.lane.laneDir, 'wip.md'), 'utf8');
  const written = /^- owner \| .+ \| the owner \| another round \| the owner ran the relay for one pass past the cap \(relay write ([0-9a-f]{12})\)\n- pass 2 \| .+ \| Codex 0\.171\.0 \(gpt-6.2-astra requested\) via the relay \| relay write ([0-9a-f]{12}), round [0-9a-f]{12}; /m.exec(wip);
  assert.ok(written, wip);
  assert.equal(written[1], written[2], 'the owner line names the pass\'s own write');
  assert.equal(wip.split('\n').filter((line) => line.startsWith('- owner |')).length, 1);

  // The record: the flag among the go's options, the pass it covers as its
  // ceiling, and the relay's go inside the run as its own --past-cap go.
  const record = await s.record();
  const go = record.gos.at(-1);
  assert.equal(go.kind, 'answer');
  assert.equal(go.options.past_cap, true);
  assert.equal(go.ceiling, 2, 'the pass the go covers');
  assert.equal('past_cap' in record.gos[0].options, false, 'an ordinary go records no flag');
  assert.equal(record.gos[0].ceiling, 1);
  const relay = JSON.parse(await readFile(path.join(s.lane.laneDir, 'relay.json'), 'utf8'));
  assert.equal(relay.run.go.kind, 'past-cap');
  assert.equal(relay.run.go.ceiling, 2);
  assert.equal(relay.run.go.dispatch_run, pastRun);
  const goLines = renderGoLines({ record, formatTime: () => 'T' });
  assert.match(goLines.at(-1), new RegExp(`^Go: T — answer, run ${pastRun}: mode auto; reviewer codex \\(gpt-6.2-astra\\), one pass past the cap; text sha256 [0-9a-f]{64}; conversation ${PM_CONVERSATION}$`));
  assert.match(goLines[0], /^Go: T — lane start, run [0-9a-f]{12}: mode auto; reviewer codex \(gpt-6.2-astra\), ceiling 1; /);
  const check = await s.cli(['review-check', '--root', s.ws.rootDir, '--session', s.laneId]);
  assert.match(check.out, /2 against a cap of 1, 1 past it/);
});

test('the cap stop after a mark: an ordinary answer with a reviewer still stops at the cap, and the past-cap go, whose turn marks the unchanged round again, gets the pass', async (t) => {
  const { s, stop } = await laneAtCapOfOne(t, {
    relayed: (ws) => ({ actions: respondR11(ws) }),
    later: () => [
      { actions: [markReady()], lastText: 'Marked again.' },
      { actions: [markReady()], lastText: 'Marked again for the pass past the cap.' },
    ],
    reviews: [{ answer: CONFIRM_R11 }],
  });
  assert.match(stop.out, /stopped: the relay stopped: the lane has run 1 pass against a cap of 1: the next pass runs past the cap\./);
  const capChoices = choicesOf(stop.out);
  assert.match(capChoices[0], PAST_CAP_GO);
  assert.match(capChoices[1], /^- or run the relay yourself for that pass, in your own terminal until it ends: `.+ review-relay --root .+ --past-cap`$/);
  const readMark = async () => JSON.parse(await readFile(path.join(s.lane.laneDir, 'ready.json'), 'utf8'));
  const waiting = await readMark();

  // An ordinary answer with a reviewer: its turn marks again, and the relay stops at the cap as before, with no pass.
  const ordinary = await s.wait(s.runIdOf(await s.answer('Go on.', ['--reviewer', 'codex', '--reviewer-model', 'gpt-6.2-astra'])));
  assert.match(ordinary.out, /stopped: the relay stopped: the lane has run 1 pass against a cap of 1: the next pass runs past the cap\./);
  assert.equal(await reviewCalls(s), 1, 'an ordinary go runs no pass past the cap');
  assert.equal((await s.record()).gos.at(-1).ceiling, 1);

  // The past-cap go: the turn always runs, the builder marks the unchanged round again, and the relay follows that new mark.
  const pastStop = await s.wait(s.runIdOf(await s.answer('One more pass.', PAST_CAP_ARGS)));
  assert.match(pastStop.out, /stopped: the relay stopped: pass 2 is clean: nothing is open or waiting\./);
  assert.doesNotMatch(pastStop.out, /--past-cap/, 'nothing waits for the reviewer, so no stop offers the go');
  const marked = await readMark();
  assert.equal(marked.round_id, waiting.round_id, 'unchanged work keeps its round id');
  assert.notEqual(marked.marked_at, waiting.marked_at, 'and the mark made again is a new mark');
  assert.equal(await reviewCalls(s), 2);
  const builders = (await s.standin.calls()).filter((call) => call.kind === 'builder');
  assert.equal(builders.length, 4, 'the past-cap go ran its builder turn though a mark already waited');
  assert.equal(builders[3].prompt, `The owner answers:\n\nOne more pass.\n\n${PAST_CAP_FRAME_LINE}`);
  assert.equal(builders[2].prompt, 'The owner answers:\n\nGo on.', 'an ordinary answer carries no such line');
  const wip = await readFile(path.join(s.lane.laneDir, 'wip.md'), 'utf8');
  assert.match(wip, /^- owner \| .+ \| the owner \| another round \| the owner ran the relay for one pass past the cap \(relay write [0-9a-f]{12}\)\n- pass 2 \| .+ \| no findings$/m);
});

test('the past-cap go\'s checks refuse with nothing recorded or started: on a lane start, with a close go, with no reviewer, below the cap, over a review log that doesn\'t parse, and on a lane that isn\'t open', async (t) => {
  const { s } = await laneToCleanPass(t);
  const before = await s.record();
  const refused = async (run, pattern) => {
    const result = await run();
    assert.ok(result.error, result.out);
    assert.match(result.error.message, pattern);
    assert.deepEqual(await s.record(), before, 'nothing was recorded');
  };
  await refused(() => s.start(['--past-cap']), /^dispatch start takes no --past-cap\.$/);
  await refused(() => s.answer('One more.', ['--past-cap']), /^--past-cap needs a reviewer in the same go: /);
  await refused(() => s.answer('One more.', ['--past-cap', '--close']), /^--past-cap and --close go in different gos: /);
  await refused(() => s.answer('One more.', PAST_CAP_ARGS), /^dispatch answer --past-cap is refused: lane disp-lane has run 2 of 3 passes, below the cap\. Give the go without --past-cap\. Nothing was recorded or started\.$/);
  const wipPath = path.join(s.lane.laneDir, 'wip.md');
  const wip = await readFile(wipPath, 'utf8');
  await writeFile(wipPath, `${wip.replace(/\n*$/, '\n')}this line is not a record\n`, 'utf8');
  await refused(() => s.answer('One more.', PAST_CAP_ARGS), /^dispatch answer --past-cap is refused: lane disp-lane's review log is malformed at wip\.md line \d+ /);
  await writeFile(wipPath, wip, 'utf8');
  assert.equal((await s.standin.calls()).filter((call) => call.kind === 'builder').length, 2, 'no turn was started');

  // A lane start whose first turn opened no lane: the lane has run no pass.
  const u = await setup(t);
  await u.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [], lastText: 'Which lane should I open?' }] } });
  await u.wait(u.runIdOf(await u.start()));
  const unopened = await u.answer('One more.', PAST_CAP_ARGS);
  assert.match(unopened.error?.message ?? '', /^dispatch answer --past-cap is refused: lane disp-lane isn't open, so it has run no pass\. Nothing was recorded or started\.$/);
  assert.equal((await u.record()).gos.length, 1);
});

test('a cap raised after a past-cap go leaves the lane below it: the relay inside the run refuses, and no pass runs', async (t) => {
  const { s } = await laneAtCapOfOne(t, {
    relayed: (ws) => ({ actions: answerR11WithoutMark(ws), lastText: 'At the cap.' }),
    later: (ws) => [{ actions: [{ type: 'run', command: 'node', args: [CLI_PATH, 'review-settings', '--root', ws.rootDir, '--round-cap', '3'], cwd: ws.tempDir }, markReady()], lastText: 'Marked.' }],
  });
  const stop = await s.wait(s.runIdOf(await s.answer('One more pass.', PAST_CAP_ARGS)));
  assert.match(stop.out, /stopped: the relay stopped: the go was for one pass past the cap, and lane disp-lane has run 1 of 3 passes, below the cap as it is now\. No pass ran; give the go again without --past-cap\./);
  assert.doesNotMatch(choicesOf(stop.out).join('\n'), /--past-cap/, 'below the cap no stop offers the go');
  assert.equal(await reviewCalls(s), 1);
  assert.doesNotMatch(await readFile(path.join(s.lane.laneDir, 'wip.md'), 'utf8'), /another round/);
  const settings = (await s.standin.calls()).find((call) => call.action === 'run' && call.argv[1] === 'review-settings');
  assert.equal(settings.status, 0, settings.stderr);
});

test('a marked round when the go named no reviewer: at the cap with a finding waiting for the reviewer the stop prints the past-cap go and the relay command with --past-cap; below the cap, or with the finding waiting for the builder, no stop offers it', async (t) => {
  const { s } = await laneAtCapOfOne(t, {
    relayed: (ws) => ({ actions: answerR11WithoutMark(ws), lastText: 'At the cap.' }),
    later: () => [{ actions: [markReady()], lastText: 'Marked.' }],
  });
  const stop = await s.wait(s.runIdOf(await s.answer('Mark the round.')));
  assert.match(stop.out, /stopped: the builder marked round [0-9a-f]{12} ready for review, and the go named no reviewer\./);
  const choices = choicesOf(stop.out);
  assert.match(choices[0], /^- one more pass past the cap, in one go: `.+ dispatch answer --root .+ --session disp-lane --text '<your answer>' --past-cap --reviewer codex --reviewer-model <model>`$/);
  assert.match(choices[1], /^- or relay the round it marked yourself, for that one pass, in your own terminal until it ends: `.+ review-relay --root .+ --session disp-lane --reviewer codex --reviewer-model <model> --builder-mode auto --conversation-closed --past-cap`$/);
  assert.match(choices[2], /^- or answer first: /);
  assert.equal(choices.length, 3);

  // Below the cap, a marked round with no reviewer prints the plain relay command.
  const u = await setup(t);
  await u.standin.setScenario({ codex: { version: '0.171.0' }, claude: { version: '2.1.330', builderTurns: [{ actions: [startLane(u.ws, u.laneId), setHandoff('The answer is ready.'), markReady()], lastText: 'Marked.' }] } });
  const below = await u.wait(u.runIdOf(await u.start()));
  assert.match(choicesOf(below.out)[0], /^- relay the round it marked: `.+ review-relay --root .+ --conversation-closed`$/);
  assert.doesNotMatch(below.out, /--past-cap/);

  // At the cap with the finding still waiting for the builder, the builder's stop offers no pass.
  const { stop: unanswered } = await laneAtCapOfOne(t, { relayed: () => ({ actions: [], lastText: 'I need the owner first.' }) });
  assert.match(unanswered.out, /without a response line for pass 1; R1\.1 still waits for the builder/);
  assert.doesNotMatch(unanswered.out, /--past-cap/);
});

// Review pass 1's findings.

const CLEAN_PASS = { read: 'the diff', verdicts: [], findings: [], summary: 'Clean.' };

test('a past-cap go covers the one pass it named: a turn that puts back an older log, still at the cap, gets no pass, where the go\'s ceiling would have covered two (pass 1, R1.1)', async (t) => {
  const { s } = await laneAtCapOfOne(t, {
    relayed: (ws) => ({ actions: answerR11WithoutMark(ws), lastText: 'At the cap.' }),
    later: () => [{ actions: [markReady()], lastText: 'Marked.' }, { actions: respondR21() }],
    reviews: [{ answer: CONFIRM_R11_AND_A_NIT }],
  });
  const wipPath = path.join(s.lane.laneDir, 'wip.md');
  const older = await readFile(wipPath, 'utf8');
  assert.equal(older.split('\n').filter((line) => line.startsWith('- pass ')).length, 1, 'one pass, at a cap of 1');
  // The first past-cap go: pass 2, the builder's answer, and the cap again.
  const first = await s.wait(s.runIdOf(await s.answer('One more pass.', PAST_CAP_ARGS)));
  assert.match(first.out, /the lane has run 2 passes against a cap of 1/);
  assert.equal(await reviewCalls(s), 2);
  // The second go is for pass 3. Its turn puts back the log as it stood with
  // one pass, which is still at the cap, and marks.
  await s.standin.setScenario({
    codex: { version: '0.171.0', reviewTurns: [{ answer: CONFIRM_R11_AND_A_NIT }] },
    claude: { version: '2.1.330', builderTurns: [{ actions: [{ type: 'write-file', path: wipPath, content: older }, markReady()], lastText: 'Marked.' }] },
  });
  const second = await s.answer('One more pass.', PAST_CAP_ARGS);
  const secondRun = s.runIdOf(second);
  assert.equal((await s.record()).gos.at(-1).ceiling, 3, 'the go names pass 3');
  const stop = await s.wait(secondRun);
  assert.match(stop.out, /stopped: the relay stopped: the go was for pass 3, one pass past the cap, and lane disp-lane's review log now holds 1 pass, not the 2 it held when the go was given\. No pass ran; give the go again\./);
  assert.equal(await reviewCalls(s), 2, 'no reviewer was started');
  assert.equal((await readFile(wipPath, 'utf8')).split('\n').filter((line) => line.startsWith('- pass ')).length, 1, 'and no pass was written');
});

test('the printed past-cap go carries the stopped run\'s reviewer effort, as the relay\'s command does (pass 1, R1.4)', () => {
  const commands = (extra) => stopCommands({ cli: 'vibecompass', rootDir: '/tmp/root', laneId: 'disp-lane', reviewer: 'codex', reviewerModel: 'gpt-small', mode: 'auto', ...extra });
  assert.equal(commands({ reviewerEffort: 'high' }).pastCap(), "vibecompass dispatch answer --root /tmp/root --session disp-lane --text '<your answer>' --past-cap --reviewer codex --reviewer-model gpt-small --reviewer-effort high");
  assert.match(commands({ reviewerEffort: 'high' }).relay(['--past-cap']), / --reviewer-model gpt-small --reviewer-effort high /);
  assert.equal(commands({}).pastCap(), "vibecompass dispatch answer --root /tmp/root --session disp-lane --text '<your answer>' --past-cap --reviewer codex --reviewer-model gpt-small", 'a run that named no level prints none');
});

test('a cap stop reads the lane as it is: with nothing waiting for the reviewer it offers the relay\'s command as before and not the go, and a cap raised above the passes run while the builder answers the pass past it ends the go as used up, while one raised only to the passes run stays a cap stop (pass 1, R1.5; pass 3, R2.1)', async (t) => {
  // A clean pass at the cap, then new work marked: a cap stop with no finding open.
  const s = await setup(t, { review: CAP_OF_ONE });
  await s.standin.setScenario({
    codex: { version: '0.171.0', reviewTurns: [{ answer: CLEAN_PASS, threadId: 'thread-e' }] },
    claude: { version: '2.1.330', builderTurns: [
      { hooksBefore: 3, actions: [startLane(s.ws, s.laneId), setHandoff('The answer is ready.'), markReady()], lastText: 'Marked.' },
      { actions: [{ type: 'write-file', path: path.join(s.ws.appDir, 'src', 'index.js'), content: 'export const answer = 44;\n' }, markReady()], lastText: 'Marked more work.' },
    ] },
  });
  const clean = await s.wait(s.runIdOf(await s.start(['--reviewer', 'codex', '--reviewer-model', 'gpt-6.2-astra'])));
  assert.match(clean.out, /pass 1 is clean/);
  const stop = await s.wait(s.runIdOf(await s.answer('Add the rest.', ['--reviewer', 'codex', '--reviewer-model', 'gpt-6.2-astra'])));
  assert.match(stop.out, /stopped: the relay stopped: the lane has run 1 pass against a cap of 1: the next pass runs past the cap\./);
  const choices = choicesOf(stop.out);
  assert.match(choices[0], /^- one more pass past the cap: `.+ review-relay --root .+ --past-cap`$/, 'as before the go existed');
  assert.ok(choices.every((choice) => !/ dispatch answer .+ --past-cap/.test(choice)), stop.out);
  assert.equal(choices.length, 3);

  // A past-cap go whose pass, pass 2, leaves a finding; the builder answers it, raises the cap, and marks.
  const pastCapRunWithCapRaisedTo = async (cap) => {
    const { s: lane } = await laneAtCapOfOne(t, {
      relayed: (ws) => ({ actions: answerR11WithoutMark(ws), lastText: 'At the cap.' }),
      later: (ws) => [
        { actions: [markReady()], lastText: 'Marked.' },
        { actions: [respondR21()[0], { type: 'run', command: 'node', args: [CLI_PATH, 'review-settings', '--root', ws.rootDir, '--round-cap', String(cap)], cwd: ws.tempDir }, { type: 'mark-ready' }] },
      ],
      reviews: [{ answer: CONFIRM_R11_AND_A_NIT }],
    });
    const stopped = await lane.wait(lane.runIdOf(await lane.answer('One more pass.', PAST_CAP_ARGS)));
    assert.equal(await reviewCalls(lane), 2);
    return stopped;
  };
  // Raised to more than the two passes run: the lane is below the cap, and the go is used up.
  const raised = await pastCapRunWithCapRaisedTo(5);
  assert.match(raised.out, /stopped: the relay stopped: this run's go covered one pass past the cap as it then was, and the cap is now 5: the go is used up\./);
  assert.doesNotMatch(raised.out, /the next pass runs past the cap/);
  assert.doesNotMatch(choicesOf(raised.out).join('\n'), /--past-cap/, 'below the cap as it is now, no choice offers a pass past it');
  // Raised only to the two passes run: the lane is still at the cap, and the next pass is past it, as before (pass 3, R2.1).
  const stillAtCap = await pastCapRunWithCapRaisedTo(2);
  assert.match(stillAtCap.out, /stopped: the relay stopped: the lane has run 2 passes against a cap of 2: the next pass runs past the cap\./);
  assert.doesNotMatch(stillAtCap.out, /the go is used up/);
  assert.match(choicesOf(stillAtCap.out)[0], PAST_CAP_GO);
});

test('the help and the role text name the past-cap go, with no decision number', async (t) => {
  const s = await setup(t);
  const help = (await s.cli(['--help'])).out;
  assert.match(help, /vibecompass dispatch answer --session <lane-id> --text <owner's words> \[--reviewer codex --reviewer-model <model> \[--reviewer-effort <level>\] \[--past-cap\] \| --close\]/);
  assert.match(help, /^ {2}--past-cap {27}answer, with a reviewer: once the lane has reached the cap, a go for one pass past it\./m);
  // The builder answers a pass past the cap only when it leaves findings: a
  // clean pass ends the run (REL8, PM12's wording follow-up from REL7).
  assert.match(help, /^ {40}for it and marks, and the relay runs that one pass, recorded with an owner line, and, when the pass leaves findings, the builder's answer to it\.$/m);
  assert.match(help, /^ {2}--past-cap {27}Once the lane has reached the cap: one pass past it, recorded with an owner line \(and in the loop, when it leaves findings, the builder's answer\)$/m);
  assert.doesNotMatch(help, /\(and the builder's answer to it\)|\(and in the loop the builder's answer\)/);
  const context = await readFile(path.join(s.ws.rootDir, 'context.md'), 'utf8');
  const manager = await readFile(path.join(s.ws.rootDir, 'workflows', 'project-manager.md'), 'utf8');
  assert.match(context, /At the round cap you still stop and report; the owner's go for one pass past the cap says so in its turn, and in that turn you answer any finding that waits for you and run `ready-for-review`, again even if your last mark still stands, so the relay runs that one pass\./);
  assert.match(manager, /With a reviewer and `--past-cap`, once the lane has run the cap's passes, it is the go for one pass past the cap: the builder answers what waits for it and marks, and the relay runs that one pass and, when the pass leaves findings, the builder's answer to it; below the cap it is refused\./);
  assert.match(manager, /In a dispatched lane, another round is one go, `dispatch answer --past-cap` with a reviewer, which a stop at the cap prints/);
  assert.doesNotMatch(PAST_CAP_FRAME_LINE + context + manager, /\bD-\d{3}\b/);
});
