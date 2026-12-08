import assert from 'node:assert/strict';
import { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../cli.js';
import { initializeProjectMemory } from '../init.js';
import { parseSimpleYaml } from '../simple-yaml.js';
import { serializeProjectConfig } from '../project-yaml.js';
import { REVIEW_ROUND_CAP_PROMPT } from '../setup.js';
import { nonMappingParent, parseCheckValue, parseRoundCapValue, runReviewSettings } from '../review-settings.js';
import { resolveWorkflowSettings } from '../workflow.js';

// D-420 item 5: init with the flag; guided setup with an answer and with the
// default; review-settings with a valid value, each kind of invalid value, and
// no flag; and refresh keeping the block.

function captureIo() {
  const out = [];
  const err = [];
  return {
    io: { stdout: { write: (chunk) => out.push(chunk) }, stderr: { write: (chunk) => err.push(chunk) } },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

async function tempWorkspace(t, prefix) {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  return tempDir;
}

async function readProject(rootDir) {
  const source = await readFile(path.join(rootDir, 'project.yaml'), 'utf8');
  return { source, config: parseSimpleYaml(source) };
}

async function exists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

const INIT_ARGS = ['init', '--name', 'Cap Project', '--mode', 'local-only', '--repo', 'app=https://github.com/example/app.git', '--root', '.compass'];

test('init --review-round-cap writes metadata.workflow.review.round_cap', async (t) => {
  const tempDir = await tempWorkspace(t, 'vibecompass-cap-init-');
  const capture = captureIo();
  const exitCode = await runCli([...INIT_ARGS, '--review-round-cap', '5'], capture.io, { cwd: tempDir });
  assert.equal(exitCode, 0);
  const { config } = await readProject(path.join(tempDir, '.compass'));
  assert.deepEqual(config.metadata.workflow.review, { round_cap: 5 });
  assert.equal(resolveWorkflowSettings(config).review.roundCap, 5);
  assert.equal(resolveWorkflowSettings(config).review.check, 'warn');
});

test('init without the flag writes no review block, as before', async (t) => {
  const tempDir = await tempWorkspace(t, 'vibecompass-cap-init-none-');
  const exitCode = await runCli(INIT_ARGS, captureIo().io, { cwd: tempDir });
  assert.equal(exitCode, 0);
  const { source, config } = await readProject(path.join(tempDir, '.compass'));
  assert.equal(config.metadata.workflow.review, undefined);
  assert.doesNotMatch(source, /review:/);
});

test('init refuses an invalid --review-round-cap before anything is written', async (t) => {
  for (const value of ['0', '11', '2.5', 'three', '-1', '']) {
    const tempDir = await tempWorkspace(t, 'vibecompass-cap-init-bad-');
    await assert.rejects(
      runCli([...INIT_ARGS, '--review-round-cap', value], captureIo().io, { cwd: tempDir }),
      /--review-round-cap must be a whole number from 1 to 10/,
    );
    assert.equal(await exists(path.join(tempDir, '.compass')), false, `nothing is written for ${JSON.stringify(value)}`);
  }
});

async function guidedInit(t, capAnswers) {
  const tempDir = await tempWorkspace(t, 'vibecompass-cap-guided-');
  const capture = captureIo();
  const prompts = [];
  const answers = new Map([
    ['Project name', 'Guided Cap'],
    ['What should VibeCompass set up?', 'local-only'],
    ['How many repos belong to this logical project?', '1'],
    ['Repo 1 id', 'app'],
    ['Repo 1 remote (blank for local folder)', 'https://github.com/example/app.git'],
    ['Repo 1 default branch', 'main'],
    ['Use primary-repo?', ''],
    ['Directory of the designated primary repo', '.'],
    ['Scaffold workflow files (context.md plus guide READMEs)?', 'no'],
    ['Open the first builder session immediately after init?', 'no'],
  ]);
  const queue = [...capAnswers];
  const exitCode = await runCli(['init', '--guided'], capture.io, {
    cwd: tempDir,
    async prompt(spec) {
      prompts.push(spec.message);
      if (spec.message === REVIEW_ROUND_CAP_PROMPT) {
        assert.equal(spec.defaultValue, '3');
        return queue.shift();
      }
      if (!answers.has(spec.message)) {
        throw new Error(`Unexpected guided prompt: ${spec.message}`);
      }
      return answers.get(spec.message);
    },
  });
  assert.equal(exitCode, 0);
  assert.equal(queue.length, 0, 'every cap answer was asked for');
  return { tempDir, capture, prompts, ...(await readProject(path.join(tempDir, '.compass'))) };
}

test('guided setup asks for the cap, and an answer writes it', async (t) => {
  const result = await guidedInit(t, ['7']);
  assert.ok(result.prompts.includes(REVIEW_ROUND_CAP_PROMPT));
  assert.equal(REVIEW_ROUND_CAP_PROMPT, 'How many review passes run before the builder stops and asks the owner? (1 to 10)');
  assert.deepEqual(result.config.metadata.workflow.review, { round_cap: 7 });
});

test('guided setup: accepting the default writes nothing', async (t) => {
  const result = await guidedInit(t, ['']);
  assert.equal(result.config.metadata.workflow.review, undefined);
  assert.doesNotMatch(result.source, /review:/);
  assert.equal(resolveWorkflowSettings(result.config).review.roundCap, 3);
});

test('guided setup asks again after an invalid answer', async (t) => {
  const result = await guidedInit(t, ['12', 'two', '3']);
  assert.match(result.capture.stdout(), /The review cap must be a whole number from 1 to 10; got 12\./);
  assert.match(result.capture.stdout(), /The review cap must be a whole number from 1 to 10; got "two"\./);
  // An explicit 3 is an answer, so it is written.
  assert.deepEqual(result.config.metadata.workflow.review, { round_cap: 3 });
});

test('guided setup skips the question when --review-round-cap is given', async (t) => {
  const tempDir = await tempWorkspace(t, 'vibecompass-cap-guided-flag-');
  const prompts = [];
  const answers = new Map([
    ['Project name', 'Guided Cap'],
    ['What should VibeCompass set up?', 'local-only'],
    ['How many repos belong to this logical project?', '1'],
    ['Repo 1 id', 'app'],
    ['Repo 1 remote (blank for local folder)', 'https://github.com/example/app.git'],
    ['Repo 1 default branch', 'main'],
    ['Use primary-repo?', ''],
    ['Directory of the designated primary repo', '.'],
    ['Scaffold workflow files (context.md plus guide READMEs)?', 'no'],
    ['Open the first builder session immediately after init?', 'no'],
  ]);
  const exitCode = await runCli(['init', '--guided', '--review-round-cap', '4'], captureIo().io, {
    cwd: tempDir,
    async prompt(spec) {
      prompts.push(spec.message);
      if (!answers.has(spec.message)) {
        throw new Error(`Unexpected guided prompt: ${spec.message}`);
      }
      return answers.get(spec.message);
    },
  });
  assert.equal(exitCode, 0);
  assert.ok(!prompts.includes(REVIEW_ROUND_CAP_PROMPT));
  const { config } = await readProject(path.join(tempDir, '.compass'));
  assert.deepEqual(config.metadata.workflow.review, { round_cap: 4 });
});

async function initRoot(t, { review } = {}) {
  const tempDir = await tempWorkspace(t, 'vibecompass-review-settings-');
  const rootDir = path.join(tempDir, '.compass');
  await initializeProjectMemory({
    cwd: tempDir,
    rootDir,
    name: 'Review Settings Project',
    mode: 'local-only',
    repos: [{ id: 'docs', remote: 'https://github.com/example/docs.git' }],
    bootstrap: { workflow: true, claude: true },
  });
  if (review) {
    const projectPath = path.join(rootDir, 'project.yaml');
    const source = await readFile(projectPath, 'utf8');
    await writeFile(projectPath, source.replace('\n  workflow:\n', `\n  workflow:\n    review:\n${review.map((line) => `      ${line}`).join('\n')}\n`), 'utf8');
  }
  return { tempDir, rootDir };
}

test('review-settings with no flag prints the effective settings and writes nothing', async (t) => {
  const { tempDir, rootDir } = await initRoot(t);
  const before = await readFile(path.join(rootDir, 'project.yaml'), 'utf8');
  const capture = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass'], capture.io, { cwd: tempDir }), 0);
  // D-433 item 2: a check from the package's default says so, as the cap does.
  assert.equal(capture.stdout(), 'Review check: warn (default)\nReview round cap: 3 (default)\n');
  const json = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--json'], json.io, { cwd: tempDir }), 0);
  const parsed = JSON.parse(json.stdout());
  assert.equal(parsed.check, 'warn');
  assert.equal(parsed.check_source, 'default');
  assert.equal(parsed.round_cap, 3);
  assert.equal(parsed.round_cap_source, 'default');
  assert.equal(parsed.changed, false);
  assert.equal(await readFile(path.join(rootDir, 'project.yaml'), 'utf8'), before);
});

test('review-settings with no flag reports a hand-edited invalid cap with its warning', async (t) => {
  const { tempDir } = await initRoot(t, { review: ['check: block', 'round_cap: 12'] });
  const capture = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass'], capture.io, { cwd: tempDir }), 0);
  assert.match(capture.stdout(), /Review check: block\nReview round cap: 3 \(default \(invalid value ignored\)\)/);
  assert.match(capture.stderr(), /round_cap is 12, not a whole number from 1 to 10; using 3\./);
});

test('review-settings --round-cap writes the key and keeps every other key', async (t) => {
  const { tempDir, rootDir } = await initRoot(t, { review: ['check: block'] });
  const before = (await readProject(rootDir)).config;
  const capture = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--round-cap', '6'], capture.io, { cwd: tempDir }), 0);
  assert.match(capture.stdout(), /Set metadata\.workflow\.review\.round_cap to 6 .* \(was 3\)\./);
  assert.match(capture.stdout(), /The review check uses the new cap at once\. context\.md's Workflow defaults line shows it after the next `vibecompass refresh-workflow --apply`\./);
  const after = (await readProject(rootDir)).config;
  assert.deepEqual(after.metadata.workflow.review, { check: 'block', round_cap: 6 });
  const expected = structuredClone(before);
  expected.metadata.workflow.review.round_cap = 6;
  assert.deepEqual(after, expected);
  assert.equal(resolveWorkflowSettings(after).review.roundCap, 6);
  // No lock directory is left behind.
  assert.equal(await exists(path.join(rootDir, 'state', 'memory-root.lock')), false);

  const again = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--round-cap', '6'], again.io, { cwd: tempDir }), 0);
  assert.match(again.stdout(), /already 6 .*nothing written/);
});

test('review-settings keeps a quoted value that reads like a number, a boolean, or null', async (t) => {
  const { tempDir, rootDir } = await initRoot(t);
  const projectPath = path.join(rootDir, 'project.yaml');
  const source = await readFile(projectPath, 'utf8');
  await writeFile(projectPath, source.replace(/^name: .*$/m, 'name: "2026"\nlabel: "true"'), 'utf8');
  const before = (await readProject(rootDir)).config;
  assert.equal(before.name, '2026');
  assert.equal(before.label, 'true');
  const capture = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--round-cap', '4'], capture.io, { cwd: tempDir }), 0, capture.stderr());
  const after = (await readProject(rootDir));
  assert.equal(after.config.name, '2026');
  assert.equal(after.config.label, 'true');
  assert.match(after.source, /^name: "2026"$/m);
  assert.match(after.source, /^label: "true"$/m);
  const expected = structuredClone(before);
  expected.metadata.workflow.review = { round_cap: 4 };
  assert.deepEqual(after.config, expected);
});

test('the project.yaml writer quotes a string the reader would take for another type', () => {
  const config = { a: '2026', b: 'true', c: 'null', d: '~', e: '-12', f: 'false', g: 7, h: true, i: null, j: 'plain' };
  const written = serializeProjectConfig(config);
  assert.equal(written, 'a: "2026"\nb: "true"\nc: "null"\nd: "~"\ne: "-12"\nf: "false"\ng: 7\nh: true\ni: null\nj: plain\n');
  assert.deepEqual(parseSimpleYaml(written), config);
});

test('review-settings refuses each kind of invalid value and writes nothing', async (t) => {
  const { tempDir, rootDir } = await initRoot(t);
  const before = await readFile(path.join(rootDir, 'project.yaml'), 'utf8');
  for (const value of ['0', '11', '100', '-3', '2.5', '1e1', 'three', ' ', '']) {
    await assert.rejects(
      runCli(['review-settings', '--root', '.compass', '--round-cap', value], captureIo().io, { cwd: tempDir }),
      /--round-cap must be a whole number from 1 to 10/,
      `refuses ${JSON.stringify(value)}`,
    );
  }
  await assert.rejects(runCli(['review-settings', '--root', '.compass', '--round-cap'], captureIo().io, { cwd: tempDir }), /requires a value/);
  assert.equal(await readFile(path.join(rootDir, 'project.yaml'), 'utf8'), before);
});

test('parseRoundCapValue takes whole numbers 1 to 10 only', () => {
  assert.equal(parseRoundCapValue('1'), 1);
  assert.equal(parseRoundCapValue('10'), 10);
  assert.equal(parseRoundCapValue(' 4 '), 4);
  assert.equal(parseRoundCapValue(5), 5);
  assert.throws(() => parseRoundCapValue('010x'), /whole number/);
});

// D-433 item 2: `review-settings --check <warn|block|off>` writes the check as
// --round-cap writes the cap: under the lock, every other key kept, a value
// already held writing nothing, an invalid one refused before any write, and
// both flags in one write.

test('review-settings --check writes each value and keeps every other key', async (t) => {
  const { tempDir, rootDir } = await initRoot(t, { review: ['round_cap: 5'] });
  // The first write says the old value came from the package's default.
  let previous = 'warn, default';
  for (const value of ['block', 'off', 'warn']) {
    const before = (await readProject(rootDir)).config;
    const capture = captureIo();
    assert.equal(await runCli(['review-settings', '--root', '.compass', '--check', value], capture.io, { cwd: tempDir }), 0, capture.stderr());
    assert.match(capture.stdout(), new RegExp(`Set metadata\\.workflow\\.review\\.check to ${value} .* \\(was ${previous}\\)\\.`));
    assert.match(capture.stdout(), new RegExp(`\\nReview check: ${value}\\nReview round cap: 5\\n`));
    assert.match(capture.stdout(), /close-session and review-check use the new check at once\. context\.md's Workflow defaults line shows it after the next `vibecompass refresh-workflow --apply`\./);
    // Only --round-cap prints the cap's line.
    assert.doesNotMatch(capture.stdout(), /uses the new cap/);
    const after = (await readProject(rootDir)).config;
    const expected = structuredClone(before);
    expected.metadata.workflow.review = { round_cap: 5, ...expected.metadata.workflow.review, check: value };
    assert.deepEqual(after, expected);
    assert.equal(resolveWorkflowSettings(after).review.check, value);
    assert.equal(resolveWorkflowSettings(after).review.roundCap, 5);
    previous = value;
  }
  assert.equal(await exists(path.join(rootDir, 'state', 'memory-root.lock')), false);

  // A value project.yaml already holds writes nothing.
  const held = await readFile(path.join(rootDir, 'project.yaml'), 'utf8');
  const again = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--check', 'warn'], again.io, { cwd: tempDir }), 0);
  assert.match(again.stdout(), /metadata\.workflow\.review\.check is already warn .*; nothing written for it\./);
  assert.doesNotMatch(again.stdout(), /use the new check/);
  assert.equal(await readFile(path.join(rootDir, 'project.yaml'), 'utf8'), held);
  const json = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--check', 'warn', '--json'], json.io, { cwd: tempDir }), 0);
  const parsed = JSON.parse(json.stdout());
  assert.equal(parsed.changed, false);
  assert.equal(parsed.check, 'warn');
  assert.equal(parsed.check_source, 'project.yaml');
});

test('review-settings --check writes the default value when the check came from the default', async (t) => {
  const { tempDir, rootDir } = await initRoot(t);
  const capture = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--check', 'warn', '--round-cap', '3', '--json'], capture.io, { cwd: tempDir }), 0);
  const parsed = JSON.parse(capture.stdout());
  assert.equal(parsed.changed, true);
  assert.equal(parsed.check_source, 'project.yaml');
  assert.equal(parsed.round_cap_source, 'project.yaml');
  assert.deepEqual((await readProject(rootDir)).config.metadata.workflow.review, { check: 'warn', round_cap: 3 });
  const plain = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass'], plain.io, { cwd: tempDir }), 0);
  assert.equal(plain.stdout(), 'Review check: warn\nReview round cap: 3\n');

  // --check alone, with the value the default already gives, still writes it.
  const alone = await initRoot(t);
  const capture2 = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--check', 'warn'], capture2.io, { cwd: alone.tempDir }), 0);
  assert.match(capture2.stdout(), /^Set metadata\.workflow\.review\.check to warn .* \(was warn, default\)\.\nReview check: warn\nReview round cap: 3 \(default\)\n/);
  assert.deepEqual((await readProject(alone.rootDir)).config.metadata.workflow.review, { check: 'warn' });
});

test('review-settings --check with --round-cap writes both keys in one write', async (t) => {
  const { tempDir, rootDir } = await initRoot(t);
  const projectPath = path.join(rootDir, 'project.yaml');
  const before = (await readProject(rootDir)).config;
  const capture = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--check', 'block', '--round-cap', '5'], capture.io, { cwd: tempDir }), 0, capture.stderr());
  assert.match(capture.stdout(), /Set metadata\.workflow\.review\.check to block .* \(was warn, default\)\.\nSet metadata\.workflow\.review\.round_cap to 5 .* \(was 3\)\.\nReview check: block\nReview round cap: 5\n/);
  assert.match(capture.stdout(), /use the new check at once/);
  assert.match(capture.stdout(), /uses the new cap at once/);
  const after = (await readProject(rootDir)).config;
  const expected = structuredClone(before);
  expected.metadata.workflow.review = { check: 'block', round_cap: 5 };
  assert.deepEqual(after, expected);
  // No temp file is left beside project.yaml.
  assert.deepEqual((await readdir(rootDir)).filter((name) => name.startsWith('.project.yaml.')), []);

  // Both already held: nothing written, and neither effect line.
  const held = await readFile(projectPath, 'utf8');
  const again = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--round-cap', '5', '--check', 'block'], again.io, { cwd: tempDir }), 0);
  assert.match(again.stdout(), /check is already block .*nothing written for it\.\nmetadata\.workflow\.review\.round_cap is already 5 .*nothing written for it\./);
  assert.doesNotMatch(again.stdout(), /at once/);
  assert.equal(await readFile(projectPath, 'utf8'), held);

  // One changed, one held: the file holds both, and only the changed key's line prints.
  const mixed = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--check', 'off', '--round-cap', '5'], mixed.io, { cwd: tempDir }), 0);
  assert.match(mixed.stdout(), /Set metadata\.workflow\.review\.check to off .* \(was block\)\./);
  assert.match(mixed.stdout(), /round_cap is already 5/);
  assert.match(mixed.stdout(), /use the new check at once/);
  assert.doesNotMatch(mixed.stdout(), /uses the new cap at once/);
  assert.deepEqual((await readProject(rootDir)).config.metadata.workflow.review, { check: 'off', round_cap: 5 });
});

test('review-settings refuses an invalid or missing --check and writes nothing', async (t) => {
  const { tempDir, rootDir } = await initRoot(t, { review: ['check: block'] });
  const before = await readFile(path.join(rootDir, 'project.yaml'), 'utf8');
  for (const value of ['strict', 'Block', 'warn,block', 'on', '', ' ']) {
    await assert.rejects(
      runCli(['review-settings', '--root', '.compass', '--check', value], captureIo().io, { cwd: tempDir }),
      /--check must be warn, block, or off; got /,
      `refuses ${JSON.stringify(value)}`,
    );
  }
  // Refused before anything is written, the cap with it.
  await assert.rejects(
    runCli(['review-settings', '--root', '.compass', '--round-cap', '4', '--check', 'loud'], captureIo().io, { cwd: tempDir }),
    /--check must be warn, block, or off/,
  );
  await assert.rejects(runCli(['review-settings', '--root', '.compass', '--check'], captureIo().io, { cwd: tempDir }), /requires a value/);
  assert.equal(await readFile(path.join(rootDir, 'project.yaml'), 'utf8'), before);
});

test('review-settings with no flag reports a hand-edited invalid check from the default', async (t) => {
  const { tempDir } = await initRoot(t, { review: ['check: strict', 'round_cap: 4'] });
  const capture = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass'], capture.io, { cwd: tempDir }), 0);
  assert.equal(capture.stdout(), 'Review check: warn (default (invalid value ignored))\nReview round cap: 4\n');
  assert.match(capture.stderr(), /check is "strict", not warn, block, or off; using warn\./);
  const json = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--json'], json.io, { cwd: tempDir }), 0);
  assert.equal(JSON.parse(json.stdout()).check_source, 'default (invalid value ignored)');
});

// Pass 1, R1.1: a present `metadata`, `metadata.workflow`, or
// `metadata.workflow.review` that isn't a mapping is never replaced to reach
// the key; the write is refused and project.yaml is left as it was.
test('review-settings refuses to replace a parent that isn\'t a mapping, for either flag', async (t) => {
  const { tempDir, rootDir } = await initRoot(t);
  const projectPath = path.join(rootDir, 'project.yaml');
  const shapes = [
    // Pass 2's reopen of R1.1: a top-level list would be replaced whole.
    ['a top level', '- name: Shapes\n  metadata:\n    team: core\n'],
    ['metadata', 'name: Shapes\nmetadata:\n  - team: core\n'],
    ['metadata.workflow', 'name: Shapes\nmetadata:\n  team: core\n  workflow: none\n'],
    ['metadata.workflow.review', 'name: Shapes\nmetadata:\n  team: core\n  workflow:\n    review: block\n'],
  ];
  for (const [blocking, source] of shapes) {
    await writeFile(projectPath, source, 'utf8');
    assert.equal(nonMappingParent(parseSimpleYaml(source)), blocking);
    for (const flags of [['--check', 'block'], ['--round-cap', '4'], ['--check', 'off', '--round-cap', '2']]) {
      await assert.rejects(
        runCli(['review-settings', '--root', '.compass', ...flags], captureIo().io, { cwd: tempDir }),
        new RegExp(`has ${blocking.replaceAll('.', '\\.')} that isn't a mapping, and setting metadata\\.workflow\\.review\\.(check|round_cap|check and round_cap) would replace it; nothing was written\\.`),
        `${blocking} with ${flags.join(' ')}`,
      );
      assert.equal(await readFile(projectPath, 'utf8'), source, `${blocking} with ${flags.join(' ')} wrote nothing`);
    }
  }
  // Absent or empty parents are created as before.
  assert.equal(nonMappingParent(parseSimpleYaml('name: Shapes\nmetadata:\n')), null);
  assert.equal(nonMappingParent(parseSimpleYaml('name: Shapes\n')), null);
  assert.equal(await exists(path.join(rootDir, 'state', 'memory-root.lock')), false);
});

// Pass 1, R1.6: a value project.yaml already holds returns unchanged before
// anything is serialized, so metadata the writer can't serialize doesn't fail it.
test('review-settings keeps an already-held value without serializing other metadata', async (t) => {
  const { tempDir, rootDir } = await initRoot(t);
  const projectPath = path.join(rootDir, 'project.yaml');
  const source = 'name: Held\nmetadata:\n  tags:\n    - []\n  workflow:\n    review:\n      check: block\n      round_cap: 5\n';
  await writeFile(projectPath, source, 'utf8');
  assert.throws(() => serializeProjectConfig(parseSimpleYaml(source)), /Nested arrays/);
  const capture = captureIo();
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--check', 'block', '--round-cap', '5', '--json'], capture.io, { cwd: tempDir }), 0, capture.stderr());
  const parsed = JSON.parse(capture.stdout());
  assert.equal(parsed.changed, false);
  assert.equal(parsed.check, 'block');
  assert.equal(parsed.round_cap, 5);
  assert.equal(await readFile(projectPath, 'utf8'), source);
});

// Pass 1, R1.8: one replacement of project.yaml for any write, both flags
// included, and none for a request whose values are already held.
test('review-settings replaces project.yaml once per write and never for held values', async (t) => {
  const { tempDir, rootDir } = await initRoot(t);
  const replacements = [];
  const replaceProjectFile = async (filePath, text) => {
    replacements.push(filePath);
    await writeFile(filePath, text, 'utf8');
  };
  const run = (options) => runReviewSettings({ cwd: tempDir, rootDir: '.compass', replaceProjectFile, ...options });
  const count = async (options) => {
    const before = replacements.length;
    await run(options);
    return replacements.length - before;
  };
  assert.equal(await count({ check: 'block', roundCap: '5' }), 1, 'both changed: one replacement');
  assert.equal(await count({ check: 'block', roundCap: '5' }), 0, 'both held: none');
  assert.equal(await count({ check: 'off', roundCap: '5' }), 1, 'one changed: one replacement');
  assert.equal(await count({ roundCap: '6' }), 1, 'the cap alone: one replacement');
  assert.equal(await count({ check: 'off' }), 0, 'the check held: none');
  assert.equal(await count({}), 0, 'no flag: none');
  assert.deepEqual(replacements, Array(3).fill(path.join(rootDir, 'project.yaml')));
  assert.deepEqual((await readProject(rootDir)).config.metadata.workflow.review, { check: 'off', round_cap: 6 });
});

test('parseCheckValue takes warn, block, and off only', () => {
  assert.equal(parseCheckValue('warn'), 'warn');
  assert.equal(parseCheckValue(' block '), 'block');
  assert.equal(parseCheckValue('off'), 'off');
  assert.throws(() => parseCheckValue('OFF'), /must be warn, block, or off; got "OFF"/);
  assert.throws(() => parseCheckValue(undefined), /got ""/);
});

test('refresh-workflow keeps a check review-settings wrote, and context.md names the flag', async (t) => {
  const { tempDir, rootDir } = await initRoot(t);
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--check', 'block'], captureIo().io, { cwd: tempDir }), 0);
  const projectPath = path.join(rootDir, 'project.yaml');
  await writeFile(projectPath, (await readFile(projectPath, 'utf8')).replace(/package_version: .*/, 'package_version: 0.1.0'), 'utf8');
  assert.equal(await runCli(['refresh-workflow', '--root', '.compass', '--apply', '--update-package-stamp'], captureIo().io, { cwd: tempDir }), 0);
  assert.deepEqual((await readProject(rootDir)).config.metadata.workflow.review, { check: 'block' });
  const context = await readFile(path.join(rootDir, 'context.md'), 'utf8');
  // Pass 2, R2.1: both lines name the root, as the guide's commands do.
  assert.match(context, /- review check: `metadata\.workflow\.review\.check` is `block`; on a failed check, .*; `vibecompass review-settings --root \.compass --check <warn\|block\|off>` changes it\n/);
  assert.match(context, /- review round cap: `metadata\.workflow\.review\.round_cap` is 3 \(the default\); .*; `vibecompass review-settings --root \.compass --round-cap <n>` changes it\n/);
});

test('refresh-workflow keeps a review block review-settings wrote, and writes none itself', async (t) => {
  const { tempDir, rootDir } = await initRoot(t);
  assert.equal(await runCli(['review-settings', '--root', '.compass', '--round-cap', '5'], captureIo().io, { cwd: tempDir }), 0);
  const projectPath = path.join(rootDir, 'project.yaml');
  // An older stamp makes --update-package-stamp rewrite project.yaml.
  await writeFile(projectPath, (await readFile(projectPath, 'utf8')).replace(/package_version: .*/, 'package_version: 0.1.0'), 'utf8');
  const capture = captureIo();
  assert.equal(await runCli(['refresh-workflow', '--root', '.compass', '--apply', '--update-package-stamp'], capture.io, { cwd: tempDir }), 0);
  assert.match(capture.stdout(), /project\.yaml: stamp-update/);
  const { config } = await readProject(rootDir);
  assert.deepEqual(config.metadata.workflow.review, { round_cap: 5 });
  const context = await readFile(path.join(rootDir, 'context.md'), 'utf8');
  assert.match(context, /review round cap: `metadata\.workflow\.review\.round_cap` is 5/);

  // A root without the block stays without one through a refresh.
  const bare = await initRoot(t);
  const bareProject = path.join(bare.rootDir, 'project.yaml');
  await writeFile(bareProject, (await readFile(bareProject, 'utf8')).replace(/package_version: .*/, 'package_version: 0.1.0'), 'utf8');
  assert.equal(await runCli(['refresh-workflow', '--root', '.compass', '--apply', '--update-package-stamp'], captureIo().io, { cwd: bare.tempDir }), 0);
  assert.doesNotMatch(await readFile(bareProject, 'utf8'), /review:/);
});
