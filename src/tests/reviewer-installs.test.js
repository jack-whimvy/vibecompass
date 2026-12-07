import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../cli.js';
import { checkReviewerVersion, findOnPath, gateReviewerVersion, readToolInstalls } from '../relay-adapters.js';
import { captureIo, createWorkspace, openLane } from './fixtures/relay-fixtures.js';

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
  const env = { PATH: [missing, notRunnable, folderNamed, a, linked, a, b].join(':') };
  assert.deepEqual(await findOnPath('codex', { env, cwd: dir }), [first, second]);
  // An empty entry is the current folder, and a relative one is read from it.
  assert.deepEqual(await findOnPath('codex', { env: { PATH: `:${missing}` }, cwd: b }), [second]);
  assert.deepEqual(await findOnPath('codex', { env: { PATH: 'b' }, cwd: dir }), [second]);
  assert.deepEqual(await findOnPath('codex', { env: { PATH: '' }, cwd: missing }), []);
  assert.deepEqual(await findOnPath('codex', { env: {} }), []);
});

test('readToolInstalls reads each install\'s own version, unreadable ones as null', async (t) => {
  const dir = await tempDir(t);
  const first = await tool(path.join(dir, 'a'), 'codex', { version: '0.147.0' });
  const broken = await tool(path.join(dir, 'b'), 'codex', { version: '0.171.0', exit: 1 });
  const third = await tool(path.join(dir, 'c'), 'codex', { version: '0.171.0' });
  const env = { PATH: [path.dirname(first), path.dirname(broken), path.dirname(third)].join(':') };
  assert.deepEqual(await readToolInstalls('codex', { env }), [
    { path: first, version: '0.147.0' },
    { path: broken, version: null },
    { path: third, version: '0.171.0' },
  ]);
});

test('the refusal names the file that ran, the others with their versions, and the fix', () => {
  const base = { tool: 'codex', platform: 'darwin', supported: LISTED, otherTool: 'claude' };
  const choices = 'the Claude Code reviewer (`--reviewer claude`), which has no supported version on this platform either, or hand-run review (`review handoff <lane-id>` in a reviewer you start)';
  // Homebrew's older Codex ahead of npm's listed one, brushd's case.
  const wrongFirst = checkReviewerVersion({
    ...base,
    version: '0.147.0',
    installs: [{ path: '/opt/homebrew/bin/codex', version: '0.147.0' }, { path: '/Users/me/.npm-global/bin/codex', version: '0.171.0' }],
  });
  assert.equal(wrongFirst.ok, false);
  assert.equal(wrongFirst.message, `Codex 0.147.0 at /opt/homebrew/bin/codex isn't a supported reviewer version on darwin (supported: 0.171.0). The relay checks exact versions only. Also on PATH: /Users/me/.npm-global/bin/codex (0.171.0, listed). The first codex on PATH runs: put /Users/me/.npm-global/bin ahead of /opt/homebrew/bin on PATH, or remove /opt/homebrew/bin/codex. Or choose ${choices}.`);
  // An unreadable version, with another install that is listed.
  const unreadable = checkReviewerVersion({
    ...base,
    version: null,
    installs: [{ path: '/usr/local/bin/codex', version: null }, { path: '/opt/old/codex', version: '0.160.0' }, { path: '/Users/me/.npm-global/bin/codex', version: '0.171.0' }],
  });
  assert.equal(unreadable.message, `The Codex reviewer's version couldn't be read from /usr/local/bin/codex. Also on PATH: /opt/old/codex (0.160.0); /Users/me/.npm-global/bin/codex (0.171.0, listed). The first codex on PATH runs: put /Users/me/.npm-global/bin ahead of /usr/local/bin on PATH, or remove /usr/local/bin/codex. Or choose ${choices}.`);
  // No other install: install a listed version.
  const alone = checkReviewerVersion({ ...base, version: '0.172.0', installs: [{ path: '/opt/homebrew/bin/codex', version: '0.172.0' }] });
  assert.equal(alone.message, `Codex 0.172.0 at /opt/homebrew/bin/codex isn't a supported reviewer version on darwin (supported: 0.171.0). The relay checks exact versions only. No other codex is on PATH. Install Codex 0.171.0 first on PATH, ahead of /opt/homebrew/bin, or remove /opt/homebrew/bin/codex; the package installs nothing. Or choose ${choices}.`);
  // Others, none listed.
  const noneListed = checkReviewerVersion({ ...base, version: '0.147.0', installs: [{ path: '/a/codex', version: '0.147.0' }, { path: '/b/codex', version: null }] });
  assert.match(noneListed.message, /Also on PATH: \/b\/codex \(version unreadable\)\. Install Codex 0\.171\.0 first on PATH, ahead of \/a, or remove \/a\/codex; the package installs nothing\. Or choose /);
  // The search found nothing it could name.
  const unfound = checkReviewerVersion({ ...base, version: '0.147.0', installs: [] });
  assert.match(unfound.message, /^Codex 0\.147\.0 isn't a supported reviewer version on darwin \(supported: 0\.171\.0\)\. The relay checks exact versions only\. Install Codex 0\.171\.0 first on PATH; the package installs nothing\. Or choose /);
  // Without the installs, the message is 0.20.2's, word for word.
  assert.equal(checkReviewerVersion({ ...base, version: '0.147.0' }).message, `Codex 0.147.0 isn't a supported reviewer version on darwin (supported: 0.171.0). The relay checks exact versions only. Choose ${choices}.`);
  assert.equal(checkReviewerVersion({ ...base, version: null }).message, `The Codex reviewer's version couldn't be read. Choose ${choices}.`);
  // An adapter with no listed version names where it ran and offers no install.
  const disabled = checkReviewerVersion({ ...base, version: '0.171.0', supported: { codex: { darwin: [] }, claude: { darwin: [] } }, installs: [{ path: '/a/codex', version: '0.171.0' }, { path: '/b/codex', version: '0.147.0' }] });
  assert.equal(disabled.message, `The Codex reviewer isn't enabled on darwin: no Codex version has passed its capability checks there yet. Installed: 0.171.0 at /a/codex. Choose ${choices}.`);
});

test('gateReviewerVersion searches PATH only when the gate refuses', async (t) => {
  const dir = await tempDir(t);
  const log = path.join(dir, 'ran.log');
  const listed = await tool(path.join(dir, 'a'), 'codex', { version: '0.171.0', log });
  const env = { PATH: path.dirname(listed) };
  const passing = await gateReviewerVersion({ tool: 'codex', version: '0.171.0', platform: 'darwin', supported: LISTED, env });
  assert.deepEqual(passing, { ok: true, listed: ['0.171.0'], message: null });
  assert.equal(existsSync(log), false, 'no install ran for a version that passes');
  const wrong = await tool(path.join(dir, 'w'), 'codex', { version: '0.147.0' });
  const refused = await gateReviewerVersion({ tool: 'codex', version: '0.147.0', platform: 'darwin', supported: LISTED, env: { PATH: `${path.dirname(wrong)}:${path.dirname(listed)}` } });
  assert.equal(refused.ok, false);
  assert.match(refused.message, new RegExp(`^Codex 0\\.147\\.0 at ${wrong} isn't a supported reviewer version .+ Also on PATH: ${listed} \\(0\\.171\\.0, listed\\)\\. The first codex on PATH runs: put ${path.dirname(listed)} ahead of ${path.dirname(wrong)} on PATH, or remove ${wrong}\\.`));
  assert.equal(existsSync(log), true, 'the refusal read the other install\'s version');
});

/** A workspace whose PATH holds a wrong codex ahead of a listed one, and a claude the dispatch accepts. */
async function wrongCodexFirst(t, ws) {
  const bins = path.join(ws.tempDir, 'bins');
  const wrong = await tool(path.join(bins, 'homebrew'), 'codex', { version: '0.147.0' });
  const listed = await tool(path.join(bins, 'npm'), 'codex', { version: '0.171.0' });
  const claude = await tool(path.join(bins, 'claude-bin'), 'claude', { version: '2.1.330' });
  const env = { ...process.env, PATH: [path.dirname(wrong), path.dirname(listed), path.dirname(claude), ...SYSTEM_PATH].join(':') };
  delete env.VIBECOMPASS_DISPATCH_TURN;
  delete env.VIBECOMPASS_RELAY_TURN;
  delete env.CLAUDE_CODE_SESSION_ID;
  return { wrong, listed, env, home: path.join(ws.tempDir, 'home') };
}

function fixMessage(wrong, listed) {
  return new RegExp(`Codex 0\\.147\\.0 at ${wrong} isn't a supported reviewer version on darwin \\(supported: 0\\.171\\.0\\)\\. The relay checks exact versions only\\. Also on PATH: ${listed} \\(0\\.171\\.0, listed\\)\\. The first codex on PATH runs: put ${path.dirname(listed)} ahead of ${path.dirname(wrong)} on PATH, or remove ${wrong}\\.`);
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
    await runCli(['dispatch', 'start', '--root', ws.rootDir, '--session', 'installs-lane', '--prompt', promptPath, '--sha256', createHash('sha256').update(prompt).digest('hex'), '--reviewer-model', 'gpt-test'], capture.io, { cwd: ws.tempDir, env, platform: 'darwin', userInfo: { homedir: home }, supportedReviewerVersions: LISTED });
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
  const code = await runCli(['review-relay', '--root', ws.rootDir, '--session', lane.laneId, '--reviewer-model', 'gpt-test'], capture.io, { cwd: ws.tempDir, env, platform: 'darwin', supportedReviewerVersions: LISTED, userInfo: { homedir: home }, confirm: null });
  assert.equal(code, 1, capture.stdout());
  assert.match(capture.stdout(), fixMessage(wrong, listed));
});
