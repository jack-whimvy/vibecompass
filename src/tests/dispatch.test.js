import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../cli.js';
import { readDispatchRecord, readRunHistory, saveDispatchRecord } from '../dispatch-state.js';
import { runDispatchedRun } from '../dispatch.js';
import { cliSpelling } from '../relay-adapters.js';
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

async function setup(t, { claude = {}, codex = {}, laneId = 'disp-lane' } = {}) {
  const ws = await createWorkspace(t, { review: ['check: block'], prefix: 'vibecompass-dispatch-' });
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
  assert.ok(first.args.includes('Bash(*dispatch start*)') && first.args.includes('Bash(npm publish:*)'));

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
  const badReviewer = await s.start(['--reviewer-model', 'gpt-test']);
  assert.match(badReviewer.error?.message ?? '', /Codex 0\.147\.0 isn't a supported reviewer version/);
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
    ['review-relay', '--root', s.ws.rootDir, '--session', s.laneId, '--reviewer-model', 'gpt-test'],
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
  assert.equal(none.code, 1);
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
  assert.equal(stop.code, 1);
  assert.match(stop.out, /stopped: Claude Code reported a usage limit: a rate_limit_event with status rejected \(five_hour\)/);
  assert.match(stop.out, /when the limit resets, continue/);
  assert.equal((await s.record()).runs[0].ended.kind, 'usage-limit');
});

test('the printed ask rules match each go command\'s spellings', async (t) => {
  const s = await setup(t);
  const printed = await s.cli(['dispatch', 'ask-rules']);
  assert.equal(printed.code, 0);
  const rules = JSON.parse(printed.out.slice(printed.out.indexOf('{'))).permissions.ask;
  assert.deepEqual(rules, ['Bash(*review-relay*)', 'Bash(*dispatch start*)', 'Bash(*dispatch answer*)']);
  const needle = (rule) => rule.slice('Bash(*'.length, -'*)'.length);
  const spellings = {
    start: [`vibecompass dispatch start --session x --prompt p --sha256 ${'0'.repeat(64)}`, `${cliSpelling()} dispatch start --root r --session x --prompt p --sha256 h`, `npx @vibecompass/vibecompass dispatch start --session x`],
    answer: ['vibecompass dispatch answer --session x --text hi', `${cliSpelling()} dispatch answer --root r --session x --close --text bye`],
    relay: ['vibecompass review-relay --session x --reviewer-model m', `${cliSpelling()} review-relay --root r --session x --past-cap`],
  };
  for (const command of spellings.start) assert.ok(command.includes(needle(rules[1])), command);
  for (const command of spellings.answer) assert.ok(command.includes(needle(rules[2])), command);
  for (const command of spellings.relay) assert.ok(command.includes(needle(rules[0])), command);
  // The read-only commands match none, so the project manager runs them itself.
  for (const command of [`${cliSpelling()} dispatch wait 0123456789ab`, 'vibecompass list-sessions', 'vibecompass review-check --session x']) {
    assert.ok(rules.every((rule) => !command.includes(needle(rule))), command);
  }
  assert.doesNotMatch(printed.out, /\bD-\d{3}\b/);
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
  assert.equal(stop.code, 1);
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
