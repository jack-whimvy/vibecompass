import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../cli.js';
import { reportAskRules } from '../claude-settings.js';
import { dispatchAskRules } from '../dispatch.js';
import { runDispatchCheck } from '../dispatch-check.js';
import { initializeProjectMemory } from '../init.js';
import { captureIo } from './fixtures/relay-fixtures.js';

// D-431 items 1 and 3: `dispatch check` and `dispatch ask-rules`' report.
// Every tool is a stand-in script on a PATH of temporary folders only, and
// every settings file is a fixture under a temporary home and tooling root,
// never the owner's real settings.

const LISTED = { codex: { darwin: ['0.171.0'] }, claude: { darwin: [] } };
const SIX = dispatchAskRules();
const NEVER_PRINTED = ['sk-ant-api03-never-printed-value', 'Bash(rm -rf private-marker)', 'PRIVATE_SETTING_KEY'];

async function fixture(t, { review = ['check: block', 'round_cap: 5'], root = true } = {}) {
  const tempDir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vibecompass-check-')));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const rootDir = path.join(tempDir, '.compass');
  if (root) {
    await initializeProjectMemory({ cwd: tempDir, rootDir, name: 'Check Test', mode: 'local-only', repos: [{ id: 'app', remote: 'https://github.com/example/app.git' }], bootstrap: { workflow: true } });
    if (review) {
      const projectPath = path.join(rootDir, 'project.yaml');
      const source = await readFile(projectPath, 'utf8');
      await writeFile(projectPath, source.replace('\n  workflow:\n', `\n  workflow:\n    review:\n${review.map((line) => `      ${line}`).join('\n')}\n`), 'utf8');
    }
  }
  const home = path.join(tempDir, 'home');
  await mkdir(home, { recursive: true });
  const bins = path.join(tempDir, 'bins');
  const env = { PATH: '', HOME: home };
  const tool = async (folder, name, { version = null, exit = 0, log = null, broken = false } = {}) => {
    const dir = path.join(bins, folder);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, name);
    const print = version ? (name === 'claude' ? `echo '${version} (Claude Code)'` : `echo 'codex-cli ${version}'`) : '';
    const ran = log ? `echo ran >> '${log}'\n` : '';
    // `broken`: a script whose interpreter is missing, which can't start.
    await writeFile(file, broken ? '#!/nonexistent/interpreter\n' : `#!/bin/sh\n${ran}${print}\nexit ${exit}\n`, 'utf8');
    await chmod(file, 0o755);
    env.PATH = env.PATH ? `${env.PATH}:${dir}` : dir;
    return file;
  };
  const settings = async (file, value) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2), 'utf8');
  };
  const userSettings = path.join(home, '.claude', 'settings.json');
  const projectSettings = path.join(tempDir, '.claude', 'settings.json');
  const localSettings = path.join(tempDir, '.claude', 'settings.local.json');
  const run = async (args, { platform = 'darwin', extraEnv = {}, cwd = tempDir } = {}) => {
    const capture = captureIo();
    const code = await runCli(args, capture.io, { cwd, env: { ...env, ...extraEnv }, platform, supportedReviewerVersions: LISTED });
    return { code, out: capture.stdout(), err: capture.stderr() };
  };
  const check = (options = {}) => run(['dispatch', 'check', '--root', rootDir], options);
  return { tempDir, rootDir, home, env, tool, settings, userSettings, projectSettings, localSettings, run, check };
}

/** The settings a user who added the six has, with other keys the report must never print. */
function withSix(extraAsk = []) {
  return { env: { PRIVATE_SETTING_KEY: NEVER_PRINTED[0] }, permissions: { allow: ['Bash(npm test *)'], ask: [...SIX, ...extraAsk, NEVER_PRINTED[1]] }, model: 'opus' };
}

function assertNothingPrintedFromSettings(text) {
  for (const value of NEVER_PRINTED) assert.ok(!text.includes(value), `printed ${value}`);
}

test('ready: the platform, the tools that run, the ask rules, and the review settings, exit 0', async (t) => {
  const f = await fixture(t);
  const claude = await f.tool('claude-bin', 'claude', { version: '2.1.330' });
  const codex = await f.tool('npm-bin', 'codex', { version: '0.171.0' });
  await f.settings(f.userSettings, withSix());
  const result = await f.check();
  assert.equal(result.code, 0, result.out);
  assert.equal(result.out, [
    `Dispatch readiness, read only (nothing is recorded or changed): ${f.rootDir}`,
    '- Platform: macOS: the dispatch runs here.',
    `- Memory root: ${f.rootDir}`,
    `- Claude Code: ${claude} (2.1.330) runs: it meets the dispatch's minimum, 2.1.330; the newest version checked with the dispatch is 2.1.330.`,
    `- Codex: ${codex} (0.171.0) runs: a listed reviewer version (listed on macOS: 0.171.0).`,
    '- Ask rules (reported, not required), read only from each file\'s permissions.ask list:',
    `  - user settings, ${f.userSettings}: all six`,
    `  - project settings, ${f.projectSettings}: not there`,
    `  - local project settings, ${f.localSettings}: not there`,
    '  - Managed settings and a --settings file aren\'t read, so a rule there isn\'t shown; a rule is matched by its exact text.',
    '- Review settings (reported, not required): check block (project.yaml), cap 5 (project.yaml).',
    'Ready: the dispatch can run here with the Codex reviewer.',
    '',
  ].join('\n'));
  assertNothingPrintedFromSettings(result.out);
});

test('a wrong codex ahead of another: not ready, the other listed by path and never run, the fix once', async (t) => {
  const f = await fixture(t);
  await f.tool('claude-bin', 'claude', { version: '2.1.330' });
  const log = path.join(f.tempDir, 'ran.log');
  const wrong = await f.tool('homebrew', 'codex', { version: '0.147.0' });
  const listed = await f.tool('npm-bin', 'codex', { version: '0.171.0', log });
  const result = await f.check();
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, new RegExp(`^- Codex: ${wrong} \\(0\\.147\\.0\\) runs: not a listed reviewer version \\(listed on macOS: 0\\.171\\.0\\)\\. Also on PATH: ${listed} \\(version not read\\)\\. Only the codex the OS runs was run; check another with its own --version \\(\`${listed} --version\`\\)\\. If one is Codex 0\\.171\\.0, put its folder ahead of ${path.dirname(wrong)} on PATH; otherwise install Codex 0\\.171\\.0 first on PATH\\. The package installs nothing\\.$`, 'm'));
  // The other install prints once, in the fix (pass 1, R1.9), and was never run (D-432).
  assert.equal(result.out.split(`${listed} (version not read)`).length - 1, 1, result.out);
  assert.equal(existsSync(log), false, 'the check ran no install the OS wouldn\'t run');
  assert.doesNotMatch(result.out, /remove/);
  assert.match(result.out, /^Not ready: missing Codex 0\.171\.0 first on PATH\.$/m);
});

test('a codex that can\'t start is skipped as the OS skips it, and the next one runs (D-432)', async (t) => {
  const f = await fixture(t);
  await f.tool('claude-bin', 'claude', { version: '2.1.330' });
  const broken = await f.tool('homebrew', 'codex', { broken: true });
  const listed = await f.tool('npm-bin', 'codex', { version: '0.171.0' });
  const ready = await f.check();
  assert.equal(ready.code, 0, ready.out);
  assert.match(ready.out, new RegExp(`^- Codex: ${listed} \\(0\\.171\\.0\\) runs: a listed reviewer version \\(listed on macOS: 0\\.171\\.0\\)\\.$`, 'm'));
  assert.match(ready.out, new RegExp(`^  Also on PATH: ${broken} \\(can't start\\)\\.$`, 'm'));
  const alone = await fixture(t);
  await alone.tool('claude-bin', 'claude', { version: '2.1.330' });
  const only = await alone.tool('homebrew', 'codex', { broken: true });
  const none = await alone.check();
  assert.equal(none.code, 1);
  assert.match(none.out, new RegExp(`^- Codex: no codex on PATH starts: ${only} \\(can't start\\) \\(listed on macOS: 0\\.171\\.0\\)\\. Install Codex 0\\.171\\.0 first on PATH; the package installs nothing\\.$`, 'm'));
});

test('each tool missing, unreadable, too old, or newer than checked', async (t) => {
  const f = await fixture(t);
  // No tools at all.
  const none = await f.check();
  assert.equal(none.code, 1);
  assert.match(none.out, /^- Claude Code: no claude on PATH\. A dispatched builder needs Claude Code 2\.1\.330 or later\.$/m);
  assert.match(none.out, /^- Codex: no codex on PATH \(listed on macOS: 0\.171\.0\)\. The relay's Codex reviewer needs a listed version; the package installs nothing\.$/m);
  assert.match(none.out, /^Not ready: missing Claude Code 2\.1\.330 or later on PATH; Codex 0\.171\.0 on PATH\.$/m);
  // Unreadable versions.
  const claude = await f.tool('claude-bin', 'claude', { version: '2.1.330', exit: 1 });
  const codex = await f.tool('codex-bin', 'codex', { version: '0.171.0', exit: 1 });
  const unreadable = await f.check();
  assert.equal(unreadable.code, 1);
  assert.match(unreadable.out, new RegExp(`^- Claude Code: ${claude} \\(version unreadable\\) runs: Claude Code's version couldn't be read; a dispatched builder needs Claude Code 2\\.1\\.330 or later\\.$`, 'm'));
  assert.match(unreadable.out, new RegExp(`^- Codex: ${codex} \\(version unreadable\\) runs: its version couldn't be read \\(listed on macOS: 0\\.171\\.0\\)\\. No other codex is on PATH\\. Install Codex 0\\.171\\.0 first on PATH, ahead of ${path.dirname(codex)}; the package installs nothing\\.$`, 'm'));
});

test('Claude Code older than the minimum is not ready; newer runs, with the newest checked named', async (t) => {
  const older = await fixture(t);
  await older.tool('claude-bin', 'claude', { version: '2.1.329' });
  await older.tool('codex-bin', 'codex', { version: '0.171.0' });
  const refused = await older.check();
  assert.equal(refused.code, 1);
  assert.match(refused.out, /runs: Claude Code 2\.1\.329 is older than the dispatch's minimum, 2\.1\.330: a dispatched turn passes --permission-prompts none/);
  assert.match(refused.out, /^Not ready: missing Claude Code 2\.1\.330 or later first on PATH\.$/m);
  const newer = await fixture(t);
  await newer.tool('claude-bin', 'claude', { version: '2.2.0' });
  await newer.tool('codex-bin', 'codex', { version: '0.171.0' });
  const ran = await newer.check();
  assert.equal(ran.code, 0, ran.out);
  assert.match(ran.out, /runs: Claude Code 2\.2\.0 is newer than the newest version checked with the dispatch \(2\.1\.330\); it runs, and each turn's init is checked\.$/m);
});

test('two Claude Code installs are both listed, the second unread, and one file reached by two names once', async (t) => {
  const f = await fixture(t);
  const log = path.join(f.tempDir, 'ran.log');
  const first = await f.tool('native', 'claude', { version: '2.1.330' });
  const second = await f.tool('npm-claude', 'claude', { version: '2.1.318', log });
  const linkDir = path.join(f.tempDir, 'bins', 'link');
  await mkdir(linkDir, { recursive: true });
  await symlink(first, path.join(linkDir, 'claude'));
  f.env.PATH = `${f.env.PATH}:${linkDir}`;
  await f.tool('codex-bin', 'codex', { version: '0.171.0' });
  const result = await f.check();
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, new RegExp(`^- Claude Code: ${first} \\(2\\.1\\.330\\) runs: `, 'm'));
  assert.match(result.out, new RegExp(`^  Also on PATH: ${second} \\(version not read\\)\\. Only the claude the OS runs was run; check another with its own --version \\(\`${second} --version\`\\)\\.$`, 'm'));
  assert.equal(result.out.split('Also on PATH').length - 1, 1, 'the linked name is the same file');
  assert.equal(existsSync(log), false, 'the second install was never run (D-432)');
});

test('another platform, or no memory root, is not ready, and the rest is still reported', async (t) => {
  const f = await fixture(t);
  await f.tool('claude-bin', 'claude', { version: '2.1.330' });
  await f.tool('codex-bin', 'codex', { version: '0.171.0' });
  const linux = await f.check({ platform: 'linux' });
  assert.equal(linux.code, 1);
  assert.match(linux.out, /^- Platform: Linux: not supported yet; no Linux acceptance run is recorded\.$/m);
  assert.match(linux.out, /^- Codex: .+ \(0\.171\.0\) runs: not a listed reviewer version \(no Codex version is listed on Linux\)\.$/m);
  assert.match(linux.out, /^- Review settings /m);
  assert.match(linux.out, /^Not ready: missing macOS; a listed Codex version\.$/m);
  const windows = await f.check({ platform: 'win32' });
  assert.match(windows.out, /^- Platform: Windows: not supported; the dispatch runs on macOS\.$/m);
  assert.equal(windows.code, 1);
  // On Windows the tools are found as libuv's Windows search finds them
  // (pass 4, R1.3): the current folder first, then each `;` entry, a quoted
  // one unquoted, with `.com` then `.exe`; paths are listed, and the command
  // to check another is PowerShell's (R2.1).
  const winA = path.join(f.tempDir, 'win a');
  const winB = path.join(f.tempDir, "win b's");
  for (const [dir, name, line] of [[winA, 'claude.exe', "echo '2.1.330 (Claude Code)'"], [winA, 'codex.exe', "echo 'codex-cli 0.171.0'"], [winB, 'codex.com', "echo 'codex-cli 0.147.0'"]]) {
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, name), `#!/bin/sh\n${line}\n`, 'utf8');
    await chmod(path.join(dir, name), 0o755);
  }
  const onWindows = await f.check({ platform: 'win32', extraEnv: { PATH: undefined, Path: `"${winA}";${path.join(f.tempDir, 'missing')};;${winB}` } });
  assert.match(onWindows.out, new RegExp(`^- Claude Code: ${path.join(winA, 'claude.exe')} \\(2\\.1\\.330\\) runs: it meets the dispatch's minimum`, 'm'));
  assert.match(onWindows.out, new RegExp(`^- Codex: ${path.join(winA, 'codex.exe')} \\(0\\.171\\.0\\) runs: not a listed reviewer version \\(no Codex version is listed on Windows\\)\\.$`, 'm'));
  assert.ok(onWindows.out.includes(`  Also on PATH: ${path.join(winB, 'codex.com')} (version not read). Only the codex the OS runs was run; check another with its own --version (\`& '${path.join(winB, 'codex.com').replaceAll("'", "''")}' --version\`).`), onWindows.out);
  assert.match(onWindows.out, /^Not ready: missing macOS; a listed Codex version\.$/m);
  // The current folder comes first (the variable that can turn that off
  // depends on the running libuv, tested in reviewer-installs.test.js).
  const cwdCodex = path.join(f.tempDir, 'codex.exe');
  await writeFile(cwdCodex, "#!/bin/sh\necho 'codex-cli 0.160.0'\n", 'utf8');
  await chmod(cwdCodex, 0o755);
  const fromCwd = await f.check({ platform: 'win32', extraEnv: { PATH: undefined, Path: `"${winA}"` } });
  assert.match(fromCwd.out, new RegExp(`^- Codex: ${cwdCodex} \\(0\\.160\\.0\\) runs: `, 'm'));
  await rm(cwdCodex);
  const bare = await fixture(t, { root: false });
  await bare.tool('claude-bin', 'claude', { version: '2.1.330' });
  await bare.tool('codex-bin', 'codex', { version: '0.171.0' });
  const noRoot = await bare.check();
  assert.equal(noRoot.code, 1);
  assert.match(noRoot.out, new RegExp(`^- Memory root: no project\\.yaml at ${bare.rootDir}\\. Pass --root <memory root>\\.$`, 'm'));
  assert.doesNotMatch(noRoot.out, /Review settings/);
  assert.match(noRoot.out, /^Not ready: missing a memory root\.$/m);
});

test('with no --root, a lane marker that can\'t be read makes the check not ready, never a fallback root (pass 1, R1.6)', async (t) => {
  const f = await fixture(t);
  await f.tool('claude-bin', 'claude', { version: '2.1.330' });
  await f.tool('codex-bin', 'codex', { version: '0.171.0' });
  // The folder's .compass is a readable root, so a fallback to it would say Ready.
  await writeFile(path.join(f.tempDir, '.vibecompass-lane.yaml'), 'not: [a marker\n', 'utf8');
  const result = await f.run(['dispatch', 'check']);
  assert.equal(result.code, 1, result.out);
  assert.match(result.out, new RegExp(`^- Memory root: the lane marker near ${f.tempDir} can't be read \\(.+\\)\\. Pass --root <memory root>\\.$`, 'm'));
  assert.doesNotMatch(result.out, /^Ready/m);
  assert.match(result.out, /^Not ready: missing a memory root\.$/m);
  // An explicit --root is used as given.
  assert.equal((await f.check()).code, 0);
  const rules = await f.run(['dispatch', 'ask-rules']);
  assert.equal(rules.code, 0);
  assert.ok(rules.out.includes(`- The lane marker near ${f.tempDir} can't be read (`), rules.out);
  assert.ok(rules.out.includes(`so the project's files below are read from ${f.tempDir}; pass --root <memory root> to name the project.`), rules.out);
});

test('missing ask rules and the default review settings are reported, never failed', async (t) => {
  const f = await fixture(t, { review: null });
  await f.tool('claude-bin', 'claude', { version: '2.1.330' });
  await f.tool('codex-bin', 'codex', { version: '0.171.0' });
  const result = await f.check();
  assert.equal(result.code, 0, result.out);
  assert.match(result.out, /^  - user settings, .+: not there$/m);
  assert.match(result.out, /^- Review settings \(reported, not required\): check warn \(the package's default\), cap 3 \(the package's default\)\.$/m);
  const invalid = await fixture(t, { review: ['check: strict', 'round_cap: 40'] });
  await invalid.tool('claude-bin', 'claude', { version: '2.1.330' });
  await invalid.tool('codex-bin', 'codex', { version: '0.171.0' });
  const ignored = await invalid.check();
  assert.equal(ignored.code, 0, ignored.out);
  assert.match(ignored.out, /^- Review settings \(reported, not required\): check warn \(the package's default, since project\.yaml's value is ignored\), cap 3 \(the package's default, since project\.yaml's value is ignored\)\.$/m);
  assert.match(ignored.out, /^  Warning: project\.yaml metadata\.workflow\.review\.check is "strict"/m);
});

async function tree(dir) {
  const entries = [];
  const walk = async (current) => {
    for (const entry of await readdir(current, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(current, entry.name);
      const info = await stat(full);
      entries.push(`${path.relative(dir, full)} ${info.size} ${info.mtimeMs}`);
      if (entry.isDirectory()) await walk(full);
    }
  };
  await walk(dir);
  return entries.sort();
}

test('the check and the ask rules record and change nothing, and run inside a dispatched turn', async (t) => {
  const f = await fixture(t);
  await f.tool('claude-bin', 'claude', { version: '2.1.330' });
  await f.tool('codex-bin', 'codex', { version: '0.171.0' });
  await f.settings(f.userSettings, withSix());
  await f.settings(f.projectSettings, { permissions: { ask: SIX.slice(0, 4) } });
  const before = await tree(f.tempDir);
  const inTurn = await f.check({ extraEnv: { VIBECOMPASS_DISPATCH_TURN: 'aaaaaaaaaaaa/bbbbbbbbbbbb' } });
  assert.equal(inTurn.code, 0, inTurn.out);
  const rules = await f.run(['dispatch', 'ask-rules', '--root', f.rootDir], { extraEnv: { VIBECOMPASS_DISPATCH_TURN: 'aaaaaaaaaaaa/bbbbbbbbbbbb' } });
  assert.equal(rules.code, 0);
  assert.deepEqual(await tree(f.tempDir), before, 'no file was written, created, or touched');
});

test('ask-rules prints the rules, then which settings files hold them, reading only their ask lists', async (t) => {
  const f = await fixture(t);
  await f.settings(f.userSettings, withSix());
  await f.settings(f.projectSettings, { env: { PRIVATE_SETTING_KEY: NEVER_PRINTED[0] }, permissions: { ask: [SIX[0], SIX[1], SIX[4], SIX[5], NEVER_PRINTED[1]] } });
  await f.settings(f.localSettings, '{ "permissions": { "ask": [ "Bash(* review-relay)", ');
  const result = await f.run(['dispatch', 'ask-rules', '--root', f.rootDir]);
  assert.equal(result.code, 0);
  const jsonStart = result.out.indexOf('{');
  const jsonEnd = result.out.indexOf('\n}\n', jsonStart) + 2;
  assert.deepEqual(JSON.parse(result.out.slice(jsonStart, jsonEnd)).permissions.ask, SIX);
  assert.equal(result.out.slice(jsonEnd), [
    '',
    '',
    'Already in your settings? Read only from each file\'s permissions.ask list; nothing else in them is read or printed, and nothing is written:',
    `- user settings, ${f.userSettings}: all six`,
    `- project settings, ${f.projectSettings}: missing 2 of the six: ${SIX[2]}, ${SIX[3]}`,
    `- local project settings, ${f.localSettings}: can't be read (not JSON)`,
    '- Managed settings and a --settings file aren\'t read, so a rule there isn\'t shown; a rule is matched by its exact text.',
    '',
  ].join('\n'));
  assertNothingPrintedFromSettings(result.out);
  // Without --root, from the tooling root, the project files are the same.
  const fromFolder = await f.run(['dispatch', 'ask-rules']);
  assert.ok(fromFolder.out.includes(`- project settings, ${f.projectSettings}: missing 2 of the six`), fromFolder.out);
});

test('the report: every state of a settings file, and CLAUDE_CONFIG_DIR moving the user file', async (t) => {
  const f = await fixture(t);
  const toolingRoot = f.tempDir;
  // No ask list at all, and a broader rule that isn't one of the six.
  await f.settings(f.userSettings, { permissions: { allow: ['Read'] } });
  await f.settings(f.projectSettings, { permissions: { ask: ['Bash(*review-relay*)'] } });
  await mkdir(f.localSettings, { recursive: true });
  let report = await reportAskRules({ rules: SIX, env: f.env, toolingRoot });
  assert.deepEqual(report.map((entry) => [entry.scope, entry.path, entry.state, entry.reason, entry.present.length]), [
    ['user', f.userSettings, 'read', null, 0],
    ['project', f.projectSettings, 'read', null, 0],
    ['local', f.localSettings, 'unreadable', 'a folder, not a file', 0],
  ]);
  // A file the user may not read, unless the suite runs as root, which reads anything.
  await rm(f.localSettings, { recursive: true });
  await f.settings(f.localSettings, { permissions: { ask: SIX } });
  await chmod(f.localSettings, 0o000);
  t.after(() => chmod(f.localSettings, 0o644).catch(() => {}));
  report = await reportAskRules({ rules: SIX, env: f.env, toolingRoot });
  if (process.getuid?.() !== 0) assert.deepEqual([report[2].state, report[2].reason], ['unreadable', 'not permitted']);
  // A pipe in a file's place is reported, never waited on, and an oversized
  // file isn't read (pass 1, R1.7).
  await chmod(f.localSettings, 0o644);
  await rm(f.localSettings);
  const { execFileSync } = await import('node:child_process');
  execFileSync('mkfifo', [f.localSettings]);
  await f.settings(f.projectSettings, `{"permissions":{"ask":[]},"pad":"${'x'.repeat(1024 * 1024)}"}`);
  report = await reportAskRules({ rules: SIX, env: f.env, toolingRoot });
  assert.deepEqual(report.slice(1).map((entry) => [entry.state, entry.reason]), [['unreadable', 'over 1 MiB'], ['unreadable', 'not a regular file']]);
  const piped = await f.run(['dispatch', 'ask-rules', '--root', f.rootDir]);
  assert.equal(piped.code, 0);
  assert.ok(piped.out.includes(`- local project settings, ${f.localSettings}: can't be read (not a regular file)`), piped.out);
  await rm(f.localSettings);
  // CLAUDE_CONFIG_DIR is where Claude Code keeps the user's settings when set.
  const moved = path.join(f.tempDir, 'claude-config');
  await f.settings(path.join(moved, 'settings.json'), withSix());
  report = await reportAskRules({ rules: SIX, env: { ...f.env, CLAUDE_CONFIG_DIR: moved }, toolingRoot });
  assert.equal(report[0].path, path.join(moved, 'settings.json'));
  assert.equal(report[0].missing.length, 0);
  const printed = await f.run(['dispatch', 'ask-rules', '--root', f.rootDir], { extraEnv: { CLAUDE_CONFIG_DIR: moved } });
  assert.ok(printed.out.includes(`- user settings, ${path.join(moved, 'settings.json')}: all six`), printed.out);
  assertNothingPrintedFromSettings(printed.out);
});

/** Stand-in `claude` and `codex` in `dir`, listed versions, each writing its name to `log` whenever it runs. */
async function loggingTools(dir, log) {
  await mkdir(dir, { recursive: true });
  for (const [name, line] of [['claude', "echo '2.1.330 (Claude Code)'"], ['codex', "echo 'codex-cli 0.171.0'"]]) {
    await writeFile(path.join(dir, name), `#!/bin/sh\necho ${name} >> '${log}'\n${line}\n`, 'utf8');
    await chmod(path.join(dir, name), 0o755);
  }
}

/** The ready report with these two tools running, the user settings holding all six, and the fixture's review settings. */
function readyReport(f, claude, codex) {
  return [
    `Dispatch readiness, read only (nothing is recorded or changed): ${f.rootDir}`,
    '- Platform: macOS: the dispatch runs here.',
    `- Memory root: ${f.rootDir}`,
    `- Claude Code: ${claude} (2.1.330) runs: it meets the dispatch's minimum, 2.1.330; the newest version checked with the dispatch is 2.1.330.`,
    `- Codex: ${codex} (0.171.0) runs: a listed reviewer version (listed on macOS: 0.171.0).`,
    '- Ask rules (reported, not required), read only from each file\'s permissions.ask list:',
    `  - user settings, ${f.userSettings}: all six`,
    `  - project settings, ${f.projectSettings}: not there`,
    `  - local project settings, ${f.localSettings}: not there`,
    '  - Managed settings and a --settings file aren\'t read, so a rule there isn\'t shown; a rule is matched by its exact text.',
    '- Review settings (reported, not required): check block (project.yaml), cap 5 (project.yaml).',
    'Ready: the dispatch can run here with the Codex reviewer.',
    '',
  ].join('\n');
}

async function ranLines(log) {
  return existsSync(log) ? (await readFile(log, 'utf8')).trim().split('\n').sort() : [];
}

test('from another folder with a relative PATH entry, the check starts no helper and runs no tool, names the tooling root, and isn\'t ready (REL8)', async (t) => {
  const f = await fixture(t);
  const log = path.join(f.tempDir, 'ran.log');
  // The tools sit in <tooling root>/bin, named on PATH only as "bin", and in
  // an absolute folder after it.
  await loggingTools(path.join(f.tempDir, 'bin'), log);
  const absolute = path.join(f.tempDir, 'bins', 'abs');
  await loggingTools(absolute, log);
  await f.settings(f.userSettings, withSix());
  // Run from another folder, as from a lane worktree, naming the root.
  const elsewhere = path.join(f.tempDir, 'worktrees', 'lane', 'app');
  await mkdir(elsewhere, { recursive: true });
  const result = await f.run(['dispatch', 'check', '--root', f.rootDir], { cwd: elsewhere, extraEnv: { PATH: `bin:${absolute}` } });
  assert.equal(result.code, 1, result.out);
  assert.equal(result.out, [
    `Dispatch readiness, read only (nothing is recorded or changed): ${f.rootDir}`,
    '- Platform: macOS: the dispatch runs here.',
    `- Memory root: ${f.rootDir}`,
    `- Claude Code and Codex: not looked up, and nothing was run. PATH has relative entries (bin), and a relative entry, an empty one included, resolves from the folder a command runs in: this check runs in ${elsewhere}, but a go's run starts its tools from the tooling root, ${f.tempDir}. Run the check from ${f.tempDir}, and give the go from there too.`,
    '- Ask rules (reported, not required), read only from each file\'s permissions.ask list:',
    `  - user settings, ${f.userSettings}: all six`,
    `  - project settings, ${f.projectSettings}: not there`,
    `  - local project settings, ${f.localSettings}: not there`,
    '  - Managed settings and a --settings file aren\'t read, so a rule there isn\'t shown; a rule is matched by its exact text.',
    '- Review settings (reported, not required): check block (project.yaml), cap 5 (project.yaml).',
    `Not ready: missing a check run from the tooling root, ${f.tempDir}, since PATH has relative entries.`,
    '',
  ].join('\n'));
  assert.deepEqual(await ranLines(log), [], 'a tool ran');
  // No child process starts, a helper or anything else, started with any of
  // Node's launch functions, asynchronous or synchronous: each is wrapped to
  // count its calls, and the ES module bindings are synced to the wrappers
  // (REL8 pass 1 and 2, R1.3). The control from the tooling root shows the
  // count seeing the two tool runs there.
  const launches = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = Object.fromEntries(launches.map((name) => [name, childProcess[name]]));
  let started = 0;
  for (const name of launches) {
    childProcess[name] = function counted(...args) {
      started += 1;
      return originals[name].apply(this, args);
    };
  }
  syncBuiltinESMExports();
  try {
    const deps = { env: { ...f.env, PATH: `bin:${absolute}` }, platform: 'darwin', supportedReviewerVersions: LISTED };
    const direct = await runDispatchCheck({ rootDir: f.rootDir, cwd: elsewhere }, deps);
    assert.equal(direct.exitCode, 1, direct.text);
    assert.equal(started, 0, 'a child process started');
    const control = await runDispatchCheck({ rootDir: f.rootDir, cwd: f.tempDir }, deps);
    assert.equal(control.exitCode, 0, control.text);
    assert.ok(started >= 2, `the count saw ${started} starts from the tooling root`);
  } finally {
    Object.assign(childProcess, originals);
    syncBuiltinESMExports();
  }
  await rm(log, { force: true });
  // An empty entry is a relative one, the current folder.
  const empty = await f.run(['dispatch', 'check', '--root', f.rootDir], { cwd: elsewhere, extraEnv: { PATH: `${absolute}:` } });
  assert.equal(empty.code, 1, empty.out);
  assert.ok(empty.out.includes(`- Claude Code and Codex: not looked up, and nothing was run. PATH has relative entries (an empty one, the current folder), and a relative entry`), empty.out);
  assert.match(empty.out, /^Not ready: missing a check run from the tooling root, .+, since PATH has relative entries\.$/m);
  assert.deepEqual(await ranLines(log), [], 'a tool ran');
});

test('from the tooling root with a relative PATH entry, or from any folder with none, the tools are looked up and run as before (REL8)', async (t) => {
  const f = await fixture(t);
  const log = path.join(f.tempDir, 'ran.log');
  const bin = path.join(f.tempDir, 'bin');
  await loggingTools(bin, log);
  await f.settings(f.userSettings, withSix());
  const expected = readyReport(f, path.join(bin, 'claude'), path.join(bin, 'codex'));
  for (const PATH of ['bin', `bin:${path.join(f.tempDir, 'missing')}:`]) {
    const fromRoot = await f.run(['dispatch', 'check', '--root', f.rootDir], { cwd: f.tempDir, extraEnv: { PATH } });
    assert.equal(fromRoot.code, 0, fromRoot.out);
    assert.equal(fromRoot.out, expected);
  }
  assert.deepEqual(await ranLines(log), ['claude', 'claude', 'codex', 'codex'], 'each run ran the two tools once');
  // No relative entry: from another folder too, the same report.
  const elsewhere = path.join(f.tempDir, 'worktrees', 'lane', 'app');
  await mkdir(elsewhere, { recursive: true });
  const fromElsewhere = await f.run(['dispatch', 'check', '--root', f.rootDir], { cwd: elsewhere, extraEnv: { PATH: bin } });
  assert.equal(fromElsewhere.code, 0, fromElsewhere.out);
  assert.equal(fromElsewhere.out, expected);
});

test('one folder named through two paths counts as the tooling root, compared by real path (REL8, as pass 7\'s R5.1)', async (t) => {
  const f = await fixture(t);
  const log = path.join(f.tempDir, 'ran.log');
  const bin = path.join(f.tempDir, 'bin');
  await loggingTools(bin, log);
  await f.settings(f.userSettings, withSix());
  const link = path.join(f.tempDir, 'self');
  await symlink(f.tempDir, link);
  // Run in the tooling root through the link.
  const throughLink = await f.run(['dispatch', 'check', '--root', f.rootDir], { cwd: link, extraEnv: { PATH: 'bin' } });
  assert.equal(throughLink.code, 0, throughLink.out);
  assert.equal(throughLink.out, readyReport(f, path.join(bin, 'claude'), path.join(bin, 'codex')));
  // The root named through the link, run in the folder itself.
  const rootThroughLink = await f.run(['dispatch', 'check', '--root', path.join(link, '.compass')], { cwd: f.tempDir, extraEnv: { PATH: 'bin' } });
  assert.equal(rootThroughLink.code, 0, rootThroughLink.out);
  assert.doesNotMatch(rootThroughLink.out, /not looked up/);
  assert.match(rootThroughLink.out, new RegExp(`^- Codex: ${path.join(link, 'bin', 'codex')} \\(0\\.171\\.0\\) runs: a listed reviewer version`, 'm'));
  assert.deepEqual(await ranLines(log), ['claude', 'claude', 'codex', 'codex']);
  // A macOS firmlink gives one folder two real paths (/private and
  // /System/Volumes/Data/private): one device and inode counts as the tooling
  // root too, so the check never sends you to the folder you are in (REL8
  // pass 1, R1.1).
  const firm = path.join('/System/Volumes/Data', f.tempDir);
  if (process.platform === 'darwin' && existsSync(firm) && (await realpath(firm)) !== f.tempDir) {
    const viaFirmlink = await f.run(['dispatch', 'check', '--root', path.join(firm, '.compass')], { cwd: f.tempDir, extraEnv: { PATH: 'bin' } });
    assert.equal(viaFirmlink.code, 0, viaFirmlink.out);
    assert.doesNotMatch(viaFirmlink.out, /not looked up/);
    const fromFirmlink = await f.run(['dispatch', 'check', '--root', f.rootDir], { cwd: firm, extraEnv: { PATH: 'bin' } });
    assert.equal(fromFirmlink.code, 0, fromFirmlink.out);
  }
});

test('the check quotes a path with a space in the --version command it suggests (pass 2, R2.1)', async (t) => {
  const f = await fixture(t);
  await f.tool('claude-bin', 'claude', { version: '2.1.330' });
  const listed = await f.tool('npm-bin', 'codex', { version: '0.171.0' });
  const spaced = await f.tool('Example Tools', 'codex', { version: '0.160.0' });
  const result = await f.check();
  assert.equal(result.code, 0, result.out);
  assert.ok(result.out.includes(`  Also on PATH: ${spaced} (version not read). Only the codex the OS runs was run; check another with its own --version (\`'${spaced}' --version\`).`), result.out);
  assert.match(result.out, new RegExp(`^- Codex: ${listed} `, 'm'));
});

test('in the tooling root, its root named through another path, a long relative entry is looked up as written, never through a too-long absolute path (pass 6 and 7, R5.1)', async (t) => {
  const f = await fixture(t);
  await f.tool('claude-bin', 'claude', { version: '2.1.330' });
  const relative = [...['a', 'b', 'c', 'd'].map((letter) => letter.repeat(200)), 'e'.repeat(170)].join('/');
  const link = path.join(f.tempDir, 'self');
  await symlink(f.tempDir, link);
  const saved = process.cwd();
  // The check runs in the tooling root as this process's own folder, with the
  // root named through the link, so the tooling root is spelled differently.
  process.chdir(f.tempDir);
  try {
    await mkdir(relative, { recursive: true });
    await symlink(process.execPath, `${relative}/codex`);
    const result = await f.run(['dispatch', 'check', '--root', path.join(link, '.compass')], { cwd: f.tempDir, extraEnv: { PATH: `${f.env.PATH}:${relative}` } });
    assert.match(result.out, new RegExp(`^- Codex: ${link}/.+/codex \\(${process.versions.node.replaceAll('.', '\\.')}\\) runs: not a listed reviewer version`, 'm'));
    assert.doesNotMatch(result.out, /ENAMETOOLONG|not looked up/);
  } finally {
    // Removed by its relative path, before the folder's own removal.
    await rm('a'.repeat(200), { recursive: true, force: true });
    process.chdir(saved);
  }
});

test('after a failed start the check advises no install and names the start as missing (pass 6, R5.3)', async (t) => {
  const f = await fixture(t);
  await f.tool('claude-bin', 'claude', { version: '2.1.330' });
  await f.tool('codex-bin', 'codex', { version: '0.171.0' });
  const result = await f.check({ extraEnv: { BIG: 'x'.repeat(2_000_000) } });
  assert.equal(result.code, 1);
  assert.match(result.out, /^- Codex: no codex on PATH starts: .+ \(starting it failed: E2BIG; the OS's search stops here\) \(listed on macOS: 0\.171\.0\)\. Its start failed, which ends the OS's search there: the cause is the start itself, not the PATH entry\.$/m);
  assert.doesNotMatch(result.out, /Install Codex/);
  assert.match(result.out, /a codex that starts \(E2BIG\)/);
});
