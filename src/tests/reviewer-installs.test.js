import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../cli.js';
import { checkReviewerVersion, fileIdentity, findOnPath, gateReviewerVersion, readToolInstalls, readToolVersion, versionCommand } from '../relay-adapters.js';
import { captureIo, createWorkspace, openLane, standinPath } from './fixtures/relay-fixtures.js';

// D-431 item 2: the reviewer's version refusal names the file that ran,
// every other install on PATH with its version, and the fix. Every tool here
// is a stand-in script in a temporary folder, and PATH holds only those
// folders (and the system's own for git), never the owner's installs.

const LISTED = { codex: { darwin: ['0.171.0'] }, claude: { darwin: [] } };
const SYSTEM_PATH = ['/usr/bin', '/bin'];

async function tempDir(t, prefix = 'vibecompass-installs-') {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A stand-in that prints a version (or fails) and, when `log` is given, records that it ran. */
async function tool(dir, name, { version = null, exit = 0, log = null } = {}) {
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  const lines = ['#!/bin/sh'];
  if (log) lines.push(`echo ran >> '${log}'`);
  if (version) lines.push(name === 'claude' ? `echo '${version} (Claude Code)'` : `echo 'codex-cli ${version}'`);
  lines.push(`exit ${exit}`);
  await writeFile(file, `${lines.join('\n')}\n`, 'utf8');
  await chmod(file, 0o755);
  return file;
}

test('findOnPath lists each install in PATH order, once per folder and once per file', async (t) => {
  const dir = await tempDir(t);
  const a = path.join(dir, 'a');
  const b = path.join(dir, 'b');
  const notRunnable = path.join(dir, 'c');
  const folderNamed = path.join(dir, 'd');
  const linked = path.join(dir, 'e');
  const first = await tool(a, 'codex', { version: '0.147.0' });
  const second = await tool(b, 'codex', { version: '0.171.0' });
  await mkdir(notRunnable, { recursive: true });
  await writeFile(path.join(notRunnable, 'codex'), 'not runnable\n', { mode: 0o644 });
  await mkdir(path.join(folderNamed, 'codex'), { recursive: true });
  await mkdir(linked, { recursive: true });
  await symlink(first, path.join(linked, 'codex'));
  const missing = path.join(dir, 'missing');
  // A hard link to the second install is the same file too (pass 1, R1.9).
  const hardLinked = path.join(dir, 'h');
  await mkdir(hardLinked, { recursive: true });
  await link(second, path.join(hardLinked, 'codex'));
  const env = { PATH: [missing, notRunnable, folderNamed, a, linked, a, b, hardLinked].join(':') };
  assert.deepEqual(await findOnPath('codex', { env, cwd: dir }), [first, second]);
  // An empty entry is the current folder, and a relative one is read from it.
  assert.deepEqual(await findOnPath('codex', { env: { PATH: `:${missing}` }, cwd: b }), [second]);
  assert.deepEqual(await findOnPath('codex', { env: { PATH: 'b' }, cwd: dir }), [second]);
  assert.deepEqual(await findOnPath('codex', { env: { PATH: '' }, cwd: missing }), []);
  assert.deepEqual(await findOnPath('codex', { env: {} }), []);
  // As the OS searches (pass 1, R1.3): an unset PATH is the default search
  // path, and `..` after a missing folder finds nothing, as the OS does.
  const unset = await findOnPath('ls', { env: {} });
  assert.ok(unset.length > 0 && unset.every((file) => file === '/usr/bin/ls' || file === '/bin/ls'), JSON.stringify(unset));
  assert.deepEqual(await findOnPath('codex', { env: { PATH: `${path.join(dir, 'nonexistent')}/../a` } }), []);
  // The entry is kept as written, its trailing slash too, as libuv builds the name (pass 4, R1.1).
  assert.deepEqual(await findOnPath('codex', { env: { PATH: `${b}/` } }), [`${b}//codex`]);
  // On macOS and Linux a backslash is a filename character: `<b>\` names
  // another folder, where the OS finds nothing (pass 3, R1.3).
  assert.deepEqual(await findOnPath('codex', { env: { PATH: `${b}\\` } }), []);
  assert.deepEqual(await readToolInstalls('codex', { env: { PATH: `${b}\\` } }), []);
});

test('the relay fixtures\' PATH keeps no folder that holds a codex or claude (pass 1, R1.8)', async (t) => {
  const dir = await tempDir(t);
  const withCodex = path.join(dir, 'with-codex');
  const withClaude = path.join(dir, 'with-claude');
  const plain = path.join(dir, 'plain');
  await tool(withCodex, 'codex', { version: '0.171.0' });
  await tool(withClaude, 'claude', { version: '2.1.330' });
  await mkdir(plain, { recursive: true });
  const bin = path.join(dir, 'standin-bin');
  assert.equal(standinPath(bin, [withCodex, plain, '', withClaude, '/usr/bin'].join(':')), [bin, plain, '/usr/bin'].join(':'));
});

test('readToolInstalls runs only the install the OS runs, skipping one that can\'t start, and lists the rest unread (D-432)', async (t) => {
  const dir = await tempDir(t);
  const log = path.join(dir, 'ran.log');
  const first = await tool(path.join(dir, 'a'), 'codex', { version: '0.147.0' });
  const second = await tool(path.join(dir, 'b'), 'codex', { version: '0.171.0', log });
  const third = await tool(path.join(dir, 'c'), 'codex', { version: '0.171.0', log });
  const env = { PATH: [path.dirname(first), path.dirname(second), path.dirname(third)].join(':') };
  assert.deepEqual(await readToolInstalls('codex', { env }), [
    { path: first, status: 'runs', version: '0.147.0' },
    { path: second, status: 'not-read', version: null },
    { path: third, status: 'not-read', version: null },
  ]);
  assert.equal(existsSync(log), false, 'no install after the one that runs was run');
  // The one that runs printed no version: it still runs, its version unreadable.
  const silent = await tool(path.join(dir, 's'), 'codex', { version: '0.171.0', exit: 1 });
  assert.deepEqual(await readToolInstalls('codex', { env: { PATH: [path.dirname(silent), path.dirname(second)].join(':') } }), [
    { path: silent, status: 'runs', version: null },
    { path: second, status: 'not-read', version: null },
  ]);
  assert.equal(existsSync(log), false);
  // A first that can't start (its interpreter missing) is skipped, as the OS skips it, and the next one runs.
  const broken = await tool(path.join(dir, 'x'), 'codex', { version: '0.147.0' });
  await writeFile(broken, '#!/nonexistent/interpreter\n', 'utf8');
  assert.deepEqual(await readToolInstalls('codex', { env: { PATH: [path.dirname(broken), path.dirname(third), path.dirname(second)].join(':') } }), [
    { path: broken, status: 'cannot-start', version: null },
    { path: third, status: 'runs', version: '0.171.0' },
    { path: second, status: 'not-read', version: null },
  ]);
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1, 'only the install the OS runs ran');
});

test('the refusal names the file that ran, the others by path, and a fix that never removes the one that runs', () => {
  const base = { tool: 'codex', platform: 'darwin', supported: LISTED, otherTool: 'claude' };
  const choices = 'the Claude Code reviewer (`--reviewer claude`), which has no supported version on this platform either, or hand-run review (`review handoff <lane-id>` in a reviewer you start)';
  const runs = (p, version) => ({ path: p, status: 'runs', version });
  const unread = (p) => ({ path: p, status: 'not-read', version: null });
  const stuck = (p) => ({ path: p, status: 'cannot-start', version: null });
  // Homebrew's older Codex ahead of npm's, brushd's case: the second isn't run.
  const wrongFirst = checkReviewerVersion({ ...base, version: '0.147.0', installs: [runs('/opt/homebrew/bin/codex', '0.147.0'), unread('/Users/me/.npm-global/bin/codex')] });
  assert.equal(wrongFirst.ok, false);
  assert.equal(wrongFirst.message, `Codex 0.147.0 at /opt/homebrew/bin/codex isn't a supported reviewer version on darwin (supported: 0.171.0). The relay checks exact versions only. Also on PATH: /Users/me/.npm-global/bin/codex (version not read). Only the codex the OS runs was run; check another with its own --version (\`/Users/me/.npm-global/bin/codex --version\`). If one is Codex 0.171.0, put its folder ahead of /opt/homebrew/bin on PATH; otherwise install Codex 0.171.0 first on PATH. The package installs nothing. Or choose ${choices}.`);
  assert.doesNotMatch(wrongFirst.message, /remove/, 'never advises removing the install that runs (pass 1, R1.2)');
  // An unreadable version from the one that runs, after one that can't start.
  const unreadable = checkReviewerVersion({ ...base, version: null, installs: [stuck('/opt/old/codex'), runs('/usr/local/bin/codex', null), unread('/Users/me/.npm-global/bin/codex')] });
  assert.equal(unreadable.message, `The Codex reviewer's version couldn't be read from /usr/local/bin/codex. Also on PATH: /opt/old/codex (can't start); /Users/me/.npm-global/bin/codex (version not read). Only the codex the OS runs was run; check another with its own --version (\`/Users/me/.npm-global/bin/codex --version\`). If one is Codex 0.171.0, put its folder ahead of /usr/local/bin on PATH; otherwise install Codex 0.171.0 first on PATH. The package installs nothing. Or choose ${choices}.`);
  // No other install: install a listed version ahead of it; nothing is removed.
  const alone = checkReviewerVersion({ ...base, version: '0.172.0', installs: [runs('/opt/homebrew/bin/codex', '0.172.0')] });
  assert.equal(alone.message, `Codex 0.172.0 at /opt/homebrew/bin/codex isn't a supported reviewer version on darwin (supported: 0.171.0). The relay checks exact versions only. No other codex is on PATH. Install Codex 0.171.0 first on PATH, ahead of /opt/homebrew/bin; the package installs nothing. Or choose ${choices}.`);
  // None starts.
  const none = checkReviewerVersion({ ...base, version: null, installs: [stuck('/a/codex')] });
  assert.equal(none.message, `The Codex reviewer's version couldn't be read: /a/codex is on PATH but can't start. No other codex is on PATH. Install Codex 0.171.0 first on PATH; the package installs nothing. Or choose ${choices}.`);
  const twoStuck = checkReviewerVersion({ ...base, version: null, installs: [stuck('/a/codex'), stuck('/b/codex')] });
  assert.match(twoStuck.message, /^The Codex reviewer's version couldn't be read: \/a\/codex is on PATH but can't start\. Also on PATH: \/b\/codex \(can't start\)\. Install Codex 0\.171\.0 first on PATH; the package installs nothing\./);
  // The search found nothing it could name.
  const unfound = checkReviewerVersion({ ...base, version: '0.147.0', installs: [] });
  assert.match(unfound.message, /^Codex 0\.147\.0 isn't a supported reviewer version on darwin \(supported: 0\.171\.0\)\. The relay checks exact versions only\. Install Codex 0\.171\.0 first on PATH; the package installs nothing\. Or choose /);
  // Without the installs, the message is 0.20.2's, word for word.
  assert.equal(checkReviewerVersion({ ...base, version: '0.147.0' }).message, `Codex 0.147.0 isn't a supported reviewer version on darwin (supported: 0.171.0). The relay checks exact versions only. Choose ${choices}.`);
  assert.equal(checkReviewerVersion({ ...base, version: null }).message, `The Codex reviewer's version couldn't be read. Choose ${choices}.`);
  // An adapter with no listed version names where it ran and offers no install.
  const disabled = checkReviewerVersion({ ...base, version: '0.171.0', supported: { codex: { darwin: [] }, claude: { darwin: [] } }, installs: [runs('/a/codex', '0.171.0'), unread('/b/codex')] });
  assert.equal(disabled.message, `The Codex reviewer isn't enabled on darwin: no Codex version has passed its capability checks there yet. Installed: 0.171.0 at /a/codex. Choose ${choices}.`);
});

test('gateReviewerVersion runs the install the OS runs once, and never one the OS wouldn\'t (D-432; pass 3, R2.2)', async (t) => {
  const dir = await tempDir(t);
  const log = path.join(dir, 'ran.log');
  const listed = await tool(path.join(dir, 'a'), 'codex', { version: '0.171.0', log });
  // A later codex on PATH: a gate that accepts stops before it (pass 4, R4.1).
  const later = await tool(path.join(dir, 'later'), 'codex', { version: '0.147.0' });
  const passing = await gateReviewerVersion({ tool: 'codex', platform: 'darwin', supported: LISTED, env: { PATH: `${path.dirname(listed)}:${path.dirname(later)}` } });
  assert.deepEqual(passing, { ok: true, listed: ['0.171.0'], message: null, missing: false, version: '0.171.0', installs: [{ path: listed, status: 'runs', version: '0.171.0' }] });
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1, 'the gate\'s one version read');
  await rm(log);
  const wrong = await tool(path.join(dir, 'w'), 'codex', { version: '0.147.0' });
  const refused = await gateReviewerVersion({ tool: 'codex', platform: 'darwin', supported: LISTED, env: { PATH: `${path.dirname(wrong)}:${path.dirname(listed)}` } });
  assert.equal(refused.ok, false);
  assert.equal(refused.version, '0.147.0');
  assert.match(refused.message, new RegExp(`^Codex 0\\.147\\.0 at ${wrong} isn't a supported reviewer version .+ Also on PATH: ${listed} \\(version not read\\)\\. Only the codex the OS runs was run; check another with its own --version \\(\`${listed} --version\`\\)\\. If one is Codex 0\\.171\\.0, put its folder ahead of ${path.dirname(wrong)} on PATH`));
  // The install after the one that runs was never run (pass 1, R1.1): its probe would write the log.
  assert.equal(existsSync(log), false, 'the refusal ran no install the OS wouldn\'t run');
  const none = await gateReviewerVersion({ tool: 'codex', platform: 'darwin', supported: LISTED, env: { PATH: path.join(dir, 'empty') } });
  assert.deepEqual([none.ok, none.missing, none.message], [false, true, 'codex wasn\'t found on PATH.']);
});

/**
 * A workspace whose PATH holds a wrong codex ahead of a listed one, and a
 * claude the dispatch accepts. With `broken`, the first codex is a script
 * whose interpreter is missing, which spawns as ENOENT.
 */
async function wrongCodexFirst(t, ws, { broken = false } = {}) {
  const bins = path.join(ws.tempDir, 'bins');
  const wrong = await tool(path.join(bins, 'homebrew'), 'codex', { version: '0.147.0' });
  if (broken) await writeFile(wrong, '#!/nonexistent/interpreter\n', 'utf8');
  const listed = await tool(path.join(bins, 'npm'), 'codex', { version: '0.171.0' });
  const claude = await tool(path.join(bins, 'claude-bin'), 'claude', { version: '2.1.330' });
  const env = { ...process.env, PATH: [path.dirname(wrong), path.dirname(listed), path.dirname(claude), ...SYSTEM_PATH].join(':') };
  delete env.VIBECOMPASS_DISPATCH_TURN;
  delete env.VIBECOMPASS_RELAY_TURN;
  delete env.CLAUDE_CODE_SESSION_ID;
  return { wrong, listed, env, home: path.join(ws.tempDir, 'home') };
}

function fixMessage(wrong, listed) {
  return new RegExp(`Codex 0\\.147\\.0 at ${wrong} isn't a supported reviewer version on darwin \\(supported: 0\\.171\\.0\\)\\. The relay checks exact versions only\\. Also on PATH: ${listed} \\(version not read\\)\\. Only the codex the OS runs was run; check another with its own --version \\(\`${listed} --version\`\\)\\. If one is Codex 0\\.171\\.0, put its folder ahead of ${path.dirname(wrong)} on PATH; otherwise install Codex 0\\.171\\.0 first on PATH\\. The package installs nothing\\.`);
}

test('the dispatch prints the refusal with the paths, and records nothing', async (t) => {
  const ws = await createWorkspace(t, { prefix: 'vibecompass-installs-dispatch-' });
  const { wrong, listed, env, home } = await wrongCodexFirst(t, ws);
  const prompt = 'start session\n\nBuild it.\n';
  const promptPath = path.join(ws.tempDir, 'prompt.md');
  await writeFile(promptPath, prompt, 'utf8');
  const capture = captureIo();
  let error = null;
  try {
    await runCli(['dispatch', 'start', '--root', ws.rootDir, '--session', 'installs-lane', '--prompt', promptPath, '--sha256', createHash('sha256').update(prompt).digest('hex'), '--reviewer-model', 'gpt-6.2-astra'], capture.io, { cwd: ws.tempDir, env, platform: 'darwin', userInfo: { homedir: home }, supportedReviewerVersions: LISTED });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, capture.stdout());
  assert.match(error.message, /^dispatch start is refused: /);
  assert.match(error.message, fixMessage(wrong, listed));
  assert.match(error.message, /Nothing was recorded or started\.$/);
  assert.equal(existsSync(path.join(ws.rootDir, 'state', 'dispatch', 'installs-lane')), false);
});

test('the relay prints the refusal with the paths', async (t) => {
  const ws = await createWorkspace(t, { prefix: 'vibecompass-installs-relay-' });
  const lane = await openLane(ws, 'installs-lane', { worktree: true });
  const { wrong, listed, env, home } = await wrongCodexFirst(t, ws);
  const marked = captureIo();
  assert.equal(await runCli(['ready-for-review', '--root', ws.rootDir, '--session', lane.laneId], marked.io, { cwd: ws.tempDir, env: { ...env, CLAUDE_CODE_SESSION_ID: '' } }), 0, marked.stderr());
  const capture = captureIo();
  const code = await runCli(['review-relay', '--root', ws.rootDir, '--session', lane.laneId, '--reviewer-model', 'gpt-6.2-astra'], capture.io, { cwd: ws.tempDir, env, platform: 'darwin', supportedReviewerVersions: LISTED, userInfo: { homedir: home }, confirm: null });
  assert.equal(code, 1, capture.stdout());
  assert.match(capture.stdout(), fixMessage(wrong, listed));
});

function unreadableMessage(wrong) {
  return new RegExp(`The Codex reviewer's version couldn't be read: ${wrong} is on PATH but can't start\\. No other codex is on PATH\\. Install Codex 0\\.171\\.0 first on PATH; the package installs nothing\\.`);
}

test('a codex whose interpreter is missing is an unreadable version, named with its path, not "not found" (pass 1, R1.4)', async (t) => {
  const ws = await createWorkspace(t, { prefix: 'vibecompass-installs-broken-' });
  const lane = await openLane(ws, 'installs-lane', { worktree: true });
  // The broken codex alone: with a working one after it, the OS skips the
  // broken file and runs the next, so the gate passes.
  const { wrong, env: withListed, home } = await wrongCodexFirst(t, ws, { broken: true });
  const env = { ...withListed, PATH: withListed.PATH.split(':').filter((dir) => !dir.endsWith(`${path.sep}bins${path.sep}npm`)).join(':') };
  // The dispatch.
  const prompt = 'start session\n\nBuild it.\n';
  const promptPath = path.join(ws.tempDir, 'prompt.md');
  await writeFile(promptPath, prompt, 'utf8');
  let error = null;
  try {
    await runCli(['dispatch', 'start', '--root', ws.rootDir, '--session', 'other-lane', '--prompt', promptPath, '--sha256', createHash('sha256').update(prompt).digest('hex'), '--reviewer-model', 'gpt-6.2-astra'], captureIo().io, { cwd: ws.tempDir, env, platform: 'darwin', userInfo: { homedir: home }, supportedReviewerVersions: LISTED });
  } catch (caught) {
    error = caught;
  }
  assert.ok(error);
  assert.doesNotMatch(error.message, /wasn't found on PATH/);
  assert.match(error.message, unreadableMessage(wrong));
  assert.equal(existsSync(path.join(ws.rootDir, 'state', 'dispatch', 'other-lane')), false, 'nothing recorded');
  // The relay.
  const marked = captureIo();
  assert.equal(await runCli(['ready-for-review', '--root', ws.rootDir, '--session', lane.laneId], marked.io, { cwd: ws.tempDir, env: { ...env, CLAUDE_CODE_SESSION_ID: '' } }), 0, marked.stderr());
  const capture = captureIo();
  assert.equal(await runCli(['review-relay', '--root', ws.rootDir, '--session', lane.laneId, '--reviewer-model', 'gpt-6.2-astra'], capture.io, { cwd: ws.tempDir, env, platform: 'darwin', supportedReviewerVersions: LISTED, userInfo: { homedir: home }, confirm: null }), 1);
  assert.doesNotMatch(capture.stdout(), /wasn't found on PATH/);
  assert.match(capture.stdout(), unreadableMessage(wrong));
  // With no codex file on PATH at all, it is still "not found".
  const bare = { ...env, PATH: env.PATH.split(':').filter((dir) => !dir.endsWith(`${path.sep}bins${path.sep}homebrew`)).join(':') };
  const none = captureIo();
  assert.equal(await runCli(['review-relay', '--root', ws.rootDir, '--session', lane.laneId, '--reviewer-model', 'gpt-6.2-astra'], none.io, { cwd: ws.tempDir, env: bare, platform: 'darwin', supportedReviewerVersions: LISTED, userInfo: { homedir: home }, confirm: null }), 1);
  assert.match(none.stdout(), /codex wasn't found on PATH/);
});

test('a lookup error that ends the OS\'s search ends this one too, and no later install runs (pass 2, R1.1)', async (t) => {
  const dir = await tempDir(t);
  const log = path.join(dir, 'ran.log');
  // A folder that is a link to itself: looking a name up in it fails with ELOOP, where the OS stops.
  const loop = path.join(dir, 'loop');
  await symlink(loop, loop);
  const later = await tool(path.join(dir, 'later'), 'codex', { version: '0.171.0', log });
  const env = { PATH: [loop, path.dirname(later)].join(':') };
  assert.deepEqual(await findOnPath('codex', { env }), []);
  const installs = await readToolInstalls('codex', { env });
  assert.deepEqual(installs, [{ path: path.join(loop, 'codex'), status: 'stops-search', code: 'ELOOP', phase: 'lookup', version: null }]);
  assert.equal(existsSync(log), false, 'the install after the stop was never run');
  const refused = checkReviewerVersion({ tool: 'codex', version: null, platform: 'darwin', supported: LISTED, installs });
  assert.match(refused.message, new RegExp(`^The Codex reviewer's version couldn't be read: the OS's search stops at ${path.join(loop, 'codex')} \\(ELOOP\\)\\. The OS's search for codex stops at ${path.join(loop, 'codex')} \\(ELOOP\\) and reaches no later folder: fix or remove that PATH entry, and install Codex 0\\.171\\.0 first on PATH if none is there\\.`));
  // An install before the stop runs; the folder after it that couldn't be
  // searched is listed as such, so nothing claims every folder was seen
  // (pass 3, R3.1), and the later install is listed, never run.
  const earlier = await tool(path.join(dir, 'earlier'), 'codex', { version: '0.147.0' });
  const withRunner = await readToolInstalls('codex', { env: { PATH: [path.dirname(earlier), loop, path.dirname(later)].join(':') } });
  assert.deepEqual(withRunner, [
    { path: earlier, status: 'runs', version: '0.147.0' },
    { path: path.join(loop, 'codex'), status: 'unsearched', code: 'ELOOP', version: null },
    { path: later, status: 'not-read', version: null },
  ]);
  assert.equal(existsSync(log), false);
  const note = checkReviewerVersion({ tool: 'codex', version: '0.147.0', platform: 'darwin', supported: LISTED, installs: withRunner }).message;
  assert.match(note, new RegExp(`Also on PATH: ${path.join(loop, 'codex')} \\(couldn't be searched: ELOOP\\); ${later} \\(version not read\\)\\.`));
  assert.doesNotMatch(note, /No other codex is on PATH/);
  // Through the relay's and the dispatch's gate, the stop is named, not "wasn't found on PATH" (pass 3, R3.1).
  const stopped = await gateReviewerVersion({ tool: 'codex', platform: 'darwin', supported: LISTED, env });
  assert.equal(stopped.missing, false);
  assert.match(stopped.message, /the OS's search stops at .+\(ELOOP\)/);
});

test('an install whose #! interpreter path isn\'t ASCII still runs: the start itself decides, never a guess (pass 3, R1.1, R2.2)', async (t) => {
  const dir = await tempDir(t);
  const log = path.join(dir, 'ran.log');
  const interpreterDir = path.join(dir, 'Éditeur');
  await mkdir(interpreterDir, { recursive: true });
  await symlink('/bin/sh', path.join(interpreterDir, 'sh'));
  const first = path.join(dir, 'a', 'codex');
  await mkdir(path.dirname(first), { recursive: true });
  await writeFile(first, `#!${path.join(interpreterDir, 'sh')}\necho 'codex-cli 0.147.0'\n`, 'utf8');
  await chmod(first, 0o755);
  const second = await tool(path.join(dir, 'b'), 'codex', { version: '0.171.0', log });
  assert.deepEqual(await readToolInstalls('codex', { env: { PATH: [path.dirname(first), path.dirname(second)].join(':') } }), [
    { path: first, status: 'runs', version: '0.147.0' },
    { path: second, status: 'not-read', version: null },
  ]);
  assert.equal(existsSync(log), false, 'the second install never ran');
});

test('an overlong PATH entry is skipped as libuv skips it, its trailing slashes kept, and the gate runs what spawn runs (pass 4, R1.1)', async (t) => {
  const dir = await tempDir(t);
  const log = path.join(dir, 'ran.log');
  const first = await tool(path.join(dir, 'a'), 'codex', { version: '0.147.0', log });
  const second = await tool(path.join(dir, 'b'), 'codex', { version: '0.171.0' });
  // The first entry is longer than the OS's longest path once its slashes are
  // counted, on this host's limit (pass 5, R5.2: 4,096 bytes on Linux).
  const slashes = (process.platform === 'linux' ? 4096 : 1024) + 100;
  const env = { PATH: `${path.dirname(first)}${'/'.repeat(slashes)}:${path.dirname(second)}` };
  const installs = await readToolInstalls('codex', { env });
  assert.deepEqual(installs, [{ path: second, status: 'runs', version: '0.171.0' }]);
  assert.equal(existsSync(log), false, 'the skipped entry\'s install never ran');
  if (process.platform === 'darwin') {
    // Node's own spawn by name, as the reviewer turn launches, runs the same install.
    assert.equal((await readToolVersion('codex', { env })).version, '0.171.0');
  }
});

test('a start refused at once ends the search with its code, and an unsearchable folder after the runner is listed (pass 4, R3.1)', async (t) => {
  const dir = await tempDir(t);
  const only = await tool(path.join(dir, 'a'), 'codex', { version: '0.171.0' });
  // An environment over the OS's limit: the start fails with E2BIG, which no search goes on from.
  const big = await readToolInstalls('codex', { env: { PATH: path.dirname(only), BIG: 'x'.repeat(2_000_000) } });
  assert.equal(big.length, 1);
  assert.equal(big[0].status, 'stops-search');
  assert.equal(big[0].code, 'E2BIG');
  const refused = checkReviewerVersion({ tool: 'codex', version: null, platform: 'darwin', supported: LISTED, installs: big });
  assert.match(refused.message, /the OS's search stops at .+ \(E2BIG\)/);
  // A failed start is the start's own, not the PATH entry's (pass 5, R5.3).
  assert.equal(big[0].phase, 'start');
  assert.match(refused.message, /Starting .+ failed \(E2BIG\), which ends the OS's search for codex there: the cause is the start itself, not that PATH entry\./);
  assert.doesNotMatch(refused.message, /fix or remove that PATH entry/);
  // A folder after the install that runs that the user may not look in.
  const locked = path.join(dir, 'locked');
  await mkdir(locked, { recursive: true });
  await chmod(locked, 0o000);
  t.after(() => chmod(locked, 0o755).catch(() => {}));
  if (process.getuid?.() !== 0) {
    const listed = await readToolInstalls('codex', { env: { PATH: `${path.dirname(only)}:${locked}` } });
    assert.deepEqual(listed, [{ path: only, status: 'runs', version: '0.171.0' }, { path: path.join(locked, 'codex'), status: 'unsearched', code: 'EACCES', version: null }]);
    const note = checkReviewerVersion({ tool: 'codex', version: '0.172.0', platform: 'darwin', supported: LISTED, installs: listed }).message;
    assert.doesNotMatch(note, /No other codex is on PATH/);
    assert.match(note, /\(couldn't be searched: EACCES\)/);
  }
});

test('a long relative PATH entry is looked up as written, as the OS looks it up, not through a longer absolute path (pass 5, R5.1)', async (t) => {
  const dir = await tempDir(t);
  // A relative entry of about 980 bytes in folders of 200: within the path
  // limit as written, past it with this folder's absolute path in front.
  const parts = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(200));
  const relative = [...parts, 'e'.repeat(170)].join('/');
  const saved = process.cwd();
  process.chdir(dir);
  try {
    // Made by relative paths too: the absolute one is past the limit. The
    // tool is a link to Node itself, a real binary, as a `#!` script at this
    // path length doesn't start on macOS.
    await mkdir(relative, { recursive: true });
    await symlink(process.execPath, `${relative}/codex`);
    const node = process.versions.node;
    const installs = await readToolInstalls('codex', { env: { PATH: relative } });
    assert.equal(installs.length, 1);
    assert.equal(installs[0].status, 'runs');
    assert.equal(installs[0].version, node);
    // The gate reads the same version, never ENAMETOOLONG.
    const listedNode = { codex: { darwin: [node] }, claude: { darwin: [] } };
    const gate = await gateReviewerVersion({ tool: 'codex', platform: 'darwin', supported: listedNode, env: { PATH: relative } });
    assert.equal(gate.ok, true, gate.message);
    if (process.platform === 'darwin') assert.equal((await readToolVersion('codex', { env: { PATH: relative } })).version, node);
    // The same folder by another path (a link to it) is still this process's
    // own, so the entry is looked up as written, not through the longer
    // absolute path (pass 7, R5.1).
    await symlink('.', 'self');
    const aliased = await readToolInstalls('codex', { cwd: path.join(dir, 'self'), env: { PATH: relative } });
    assert.equal(aliased.length, 1);
    assert.equal(aliased[0].status, 'runs', JSON.stringify(aliased[0]));
    assert.equal(aliased[0].version, node);
    // On macOS a firmlink gives one folder two real paths (/private and
    // /System/Volumes/Data/private): the same device and inode is the same
    // folder too (REL8 pass 1, R1.1).
    const firm = path.join('/System/Volumes/Data', dir);
    if (process.platform === 'darwin' && existsSync(firm) && (await realpath(firm)) !== (await realpath(dir))) {
      const viaFirmlink = await readToolInstalls('codex', { cwd: firm, env: { PATH: relative } });
      assert.equal(viaFirmlink.length, 1);
      assert.equal(viaFirmlink[0].status, 'runs', JSON.stringify(viaFirmlink[0]));
      assert.equal(viaFirmlink[0].version, node);
    }
  } finally {
    // Removed by its relative path too, before the folder's own removal.
    await rm(parts[0], { recursive: true, force: true });
    process.chdir(saved);
  }
});

test('on Windows: a link to a missing file is still the one Windows picks, the current-folder rule follows libuv, and PowerShell quotes every single quote (pass 5, R1.1, R1.3, R2.1)', async (t) => {
  const dir = await tempDir(t);
  const empty = path.join(dir, 'empty');
  await mkdir(empty, { recursive: true });
  const a = path.join(dir, 'a');
  await mkdir(a, { recursive: true });
  await symlink(path.join(dir, 'gone.exe'), path.join(a, 'codex.exe'));
  const b = await tool(path.join(dir, 'b'), 'codex.exe', { version: '0.171.0' });
  const linked = await readToolInstalls('codex', { platform: 'win32', cwd: empty, env: { Path: `${a};${path.dirname(b)}` } });
  assert.equal(linked.length, 1);
  assert.equal(linked[0].path, path.join(a, 'codex.exe'));
  assert.equal(linked[0].status, 'stops-search');
  assert.equal(linked[0].phase, 'start');
  // The current folder first: always with Node 20's libuv 1.46.0; from 1.48.0
  // on, not when NoDefaultCurrentDirectoryInExePath is set.
  const here = await tool(path.join(dir, 'here'), 'codex.exe', { version: '0.160.0' });
  const withVariable = { Path: path.dirname(b), NoDefaultCurrentDirectoryInExePath: '1' };
  assert.equal((await readToolInstalls('codex', { platform: 'win32', cwd: path.dirname(here), env: withVariable, uvVersion: '1.46.0' }))[0].path, here);
  assert.equal((await readToolInstalls('codex', { platform: 'win32', cwd: path.dirname(here), env: withVariable, uvVersion: '1.48.0' }))[0].path, b);
  assert.equal((await readToolInstalls('codex', { platform: 'win32', cwd: path.dirname(here), env: { Path: path.dirname(b) }, uvVersion: '1.52.1' }))[0].path, here);
  // A typographic apostrophe in a folder name is doubled too.
  const obrien = await tool(path.join(dir, 'Tools O’Brien'), 'codex.exe', { version: '0.147.0' });
  const listed = await readToolInstalls('codex', { platform: 'win32', cwd: empty, env: { Path: `${path.dirname(b)};${path.dirname(obrien)}` } });
  assert.equal(listed[1].check, `& '${obrien.replace('’', '’’')}' --version`);
});

test('on Windows a quoted empty entry is the current folder, and a working link lists once with its file (pass 6, R1.1, R6.2)', async (t) => {
  const dir = await tempDir(t);
  const here = await tool(path.join(dir, 'here'), 'codex.exe', { version: '0.160.0' });
  const b = await tool(path.join(dir, 'b'), 'codex.exe', { version: '0.171.0' });
  const env = { Path: `"";${path.dirname(b)}`, NoDefaultCurrentDirectoryInExePath: '1' };
  assert.equal((await readToolInstalls('codex', { platform: 'win32', cwd: path.dirname(here), env, uvVersion: '1.52.1' }))[0].path, path.join(path.dirname(here), 'codex.exe'));
  // Without the quoted empty entry the setting keeps the current folder out.
  assert.equal((await readToolInstalls('codex', { platform: 'win32', cwd: path.dirname(here), env: { ...env, Path: path.dirname(b) }, uvVersion: '1.52.1' }))[0].path, b);
  // A link to the working install is the same file.
  const linkDir = path.join(dir, 'link');
  await mkdir(linkDir, { recursive: true });
  await symlink(b, path.join(linkDir, 'codex.exe'));
  const empty = path.join(dir, 'empty');
  await mkdir(empty, { recursive: true });
  const listed = await readToolInstalls('codex', { platform: 'win32', cwd: empty, env: { Path: `${path.dirname(b)};${linkDir}` } });
  assert.deepEqual(listed.map((install) => install.path), [b]);
});

test('a relative install after the runner is checked from its folder, as written (pass 6, R5.1)', async (t) => {
  const dir = await tempDir(t);
  const first = await tool(path.join(dir, 'abs'), 'codex', { version: '0.147.0' });
  await tool(path.join(dir, 'rel', 'bin'), 'codex', { version: '0.171.0' });
  const installs = await readToolInstalls('codex', { cwd: path.join(dir, 'rel'), env: { PATH: `${path.dirname(first)}:bin` } });
  assert.equal(installs[1].status, 'not-read');
  assert.equal(installs[1].check, `cd ${path.join(dir, 'rel')} && 'bin/codex' --version`);
  const note = checkReviewerVersion({ tool: 'codex', version: '0.147.0', platform: 'darwin', supported: LISTED, installs }).message;
  assert.ok(note.includes(`check another with its own --version (\`cd ${path.join(dir, 'rel')} && 'bin/codex' --version\`)`), note);
  // A folder the shell would read as an assignment still runs the file
  // (pass 7, R5.1): the word is quoted, and the command, run as given,
  // prints its version (REL8 pass 1, R1.2).
  await tool(path.join(dir, 'rel', 'TOOLS=v2'), 'codex', { version: '0.170.0' });
  const assigned = await readToolInstalls('codex', { cwd: path.join(dir, 'rel'), env: { PATH: `${path.dirname(first)}:TOOLS=v2` } });
  assert.equal(assigned[1].check, `cd ${path.join(dir, 'rel')} && 'TOOLS=v2/codex' --version`);
  const ran = spawnSync('/bin/sh', ['-c', assigned[1].check], { encoding: 'utf8' });
  assert.equal(ran.stdout.trim(), 'codex-cli 0.170.0', ran.stderr);
  // Every spelling of an assignment, `NAME+=` included, since the whole word
  // is quoted (REL8 pass 2, R1.2); /bin/zsh reads `NAME+=` as one too.
  await tool(path.join(dir, 'rel', 'TOOLS+=v2'), 'codex', { version: '0.169.0' });
  const appended = await readToolInstalls('codex', { cwd: path.join(dir, 'rel'), env: { PATH: `${path.dirname(first)}:TOOLS+=v2` } });
  assert.equal(appended[1].check, `cd ${path.join(dir, 'rel')} && 'TOOLS+=v2/codex' --version`);
  for (const shell of ['/bin/sh', '/bin/zsh'].filter((file) => existsSync(file))) {
    const result = spawnSync(shell, ['-c', appended[1].check], { encoding: 'utf8' });
    assert.equal(result.stdout.trim(), 'codex-cli 0.169.0', `${shell}: ${result.stderr}`);
  }
});

test('the check command for a relative install keeps the path as long as it was written, so one just within the path limit still runs (REL8 pass 1, R1.2)', async (t) => {
  const dir = await tempDir(t);
  const first = await tool(path.join(dir, 'abs'), 'codex', { version: '0.147.0' });
  // `<entry>/codex` two bytes short of the host's path limit: it runs as
  // written, and a `./` in front would reach the limit.
  const limit = process.platform === 'linux' ? 4096 : 1024;
  const length = limit - 2 - '/codex'.length;
  let entry = 's'.repeat(200);
  while (entry.length < length) entry += `/${'s'.repeat(Math.min(200, length - entry.length - 1))}`;
  const saved = process.cwd();
  process.chdir(dir);
  try {
    await mkdir(entry, { recursive: true });
    await symlink(process.execPath, `${entry}/codex`);
    assert.equal(Buffer.byteLength(`${entry}/codex`), limit - 2);
    const installs = await readToolInstalls('codex', { cwd: dir, env: { PATH: `${path.dirname(first)}:${entry}` } });
    assert.equal(installs[1].status, 'not-read', JSON.stringify(installs[1]));
    assert.equal(installs[1].check, `cd ${dir} && '${entry}/codex' --version`);
    const ran = spawnSync('/bin/sh', ['-c', installs[1].check], { encoding: 'utf8' });
    assert.equal(ran.stdout.trim(), `v${process.versions.node}`, ran.stderr);
  } finally {
    await rm('s'.repeat(200), { recursive: true, force: true });
    process.chdir(saved);
  }
});

test('file identity uses exact device and inode values, so two files never share one (pass 2, R1.9)', () => {
  const a = { dev: 16777232n, ino: 1152921500312571580n };
  const b = { dev: 16777232n, ino: 1152921500312571582n };
  assert.equal(Number(a.ino) === Number(b.ino), true, 'as numbers the two inodes are one');
  assert.notEqual(fileIdentity(a), fileIdentity(b));
  assert.equal(fileIdentity({ dev: 1, ino: 2 }), '1:2');
});

test('the --version command a refusal suggests quotes a path with a space (pass 2, R2.1)', async (t) => {
  const dir = await tempDir(t);
  const wrong = await tool(path.join(dir, 'a'), 'codex', { version: '0.147.0' });
  const spaced = await tool(path.join(dir, 'Example Tools'), 'codex', { version: '0.171.0' });
  assert.equal(versionCommand(spaced), `'${spaced}' --version`);
  assert.equal(versionCommand('/usr/local/bin/codex'), '/usr/local/bin/codex --version');
  const installs = await readToolInstalls('codex', { env: { PATH: [path.dirname(wrong), path.dirname(spaced)].join(':') } });
  const refused = checkReviewerVersion({ tool: 'codex', version: '0.147.0', platform: 'darwin', supported: LISTED, installs });
  assert.ok(refused.message.includes(`check another with its own --version (\`'${spaced}' --version\`)`), refused.message);
});

test('a refusal runs the install once, and its path and version come from that one run (pass 2 and pass 3, R2.2)', async (t) => {
  const dir = await tempDir(t);
  const log = path.join(dir, 'ran.log');
  const wrong = await tool(path.join(dir, 'a'), 'codex', { version: '0.147.0', log });
  const env = { PATH: path.dirname(wrong) };
  const refused = await gateReviewerVersion({ tool: 'codex', platform: 'darwin', supported: LISTED, env });
  assert.match(refused.message, new RegExp(`^Codex 0\\.147\\.0 at ${wrong} isn't a supported reviewer version`));
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1, 'one run for the gate and its refusal');
  await rm(log);
  // Through the dispatch: the go's own version read is the only run.
  const ws = await createWorkspace(t, { prefix: 'vibecompass-installs-once-' });
  const claude = await tool(path.join(ws.tempDir, 'claude-bin'), 'claude', { version: '2.1.330' });
  const prompt = 'start session\n\nBuild it.\n';
  const promptPath = path.join(ws.tempDir, 'prompt.md');
  await writeFile(promptPath, prompt, 'utf8');
  let error = null;
  try {
    await runCli(['dispatch', 'start', '--root', ws.rootDir, '--session', 'once-lane', '--prompt', promptPath, '--sha256', createHash('sha256').update(prompt).digest('hex'), '--reviewer-model', 'gpt-6.2-astra'], captureIo().io, { cwd: ws.tempDir, env: { ...process.env, PATH: [path.dirname(wrong), path.dirname(claude), ...SYSTEM_PATH].join(':') }, platform: 'darwin', userInfo: { homedir: path.join(ws.tempDir, 'home') }, supportedReviewerVersions: LISTED });
  } catch (caught) {
    error = caught;
  }
  assert.match(error?.message ?? '', /isn't a supported reviewer version/);
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1, 'one version read for the gate and its refusal');
});
