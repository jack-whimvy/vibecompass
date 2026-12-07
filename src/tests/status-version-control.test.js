import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../cli.js';
import { initializeProjectMemory } from '../init.js';
import { getProjectStatus, renderStatusText, toStatusJson } from '../status.js';
import { captureIo, createGitRepo, git } from './fixtures/relay-fixtures.js';

// D-431 item 4: `status` warns when a repository project.yaml lists has no
// folder or isn't a git repository's top level, and when the memory root is
// in no git repository. Warnings only.

async function tempDir(t) {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'vibecompass-vcs-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

/** A memory root at `rootDir` whose project.yaml lists `repos`, each `{ id, remote?, path? }`. */
async function memoryRoot(rootDir, repos, { gitRoot = false } = {}) {
  await initializeProjectMemory({
    cwd: path.dirname(rootDir),
    rootDir,
    name: 'VCS Test',
    mode: 'local-only',
    repos: repos.map((repo) => (repo.remote ? { id: repo.id, remote: repo.remote } : { id: repo.id, source: 'local', path: repo.path })),
    bootstrap: { workflow: true },
  });
  // init keeps no path for a git repository; a declared one is written by hand, as owners do.
  const projectPath = path.join(rootDir, 'project.yaml');
  let source = await readFile(projectPath, 'utf8');
  for (const repo of repos) {
    if (repo.remote && repo.path) source = source.replace(`    remote: ${repo.remote}\n`, `    remote: ${repo.remote}\n    path: ${repo.path}\n`);
  }
  await writeFile(projectPath, source, 'utf8');
  if (gitRoot) {
    await createGitRepo(rootDir, {});
  }
}

async function warningsOf(rootDir) {
  const status = await getProjectStatus({ cwd: path.dirname(rootDir), rootDir });
  return { status, warnings: status.versionControl.warnings };
}

test('no warning when every repository and the memory root are git top levels', async (t) => {
  const dir = await tempDir(t);
  await createGitRepo(path.join(dir, 'app'));
  await createGitRepo(path.join(dir, 'web-checkout'));
  const rootDir = path.join(dir, 'memory');
  await memoryRoot(rootDir, [
    { id: 'app', remote: 'https://github.com/example/app.git' },
    { id: 'web', remote: 'https://github.com/example/web.git', path: 'web-checkout' },
  ]);
  await createGitRepo(rootDir, { 'README.md': 'memory\n' });
  const { status, warnings } = await warningsOf(rootDir);
  assert.deepEqual(warnings, []);
  assert.equal(status.versionControl.status, 'ok');
  assert.doesNotMatch(renderStatusText(status), /git repository|keeps no history|no folder at/);
  assert.deepEqual(toStatusJson(status).versionControl, { status: 'ok', warnings: [] });
});

test('no warning for a memory root inside its one repository, listed at path .', async (t) => {
  const dir = await tempDir(t);
  const repoDir = path.join(dir, 'brushd');
  await createGitRepo(repoDir);
  const rootDir = path.join(repoDir, '.compass');
  await memoryRoot(rootDir, [{ id: 'brushd', remote: 'https://github.com/example/brushd.git', path: '.' }]);
  git(repoDir, ['add', '.compass']);
  git(repoDir, ['commit', '-q', '-m', 'memory']);
  assert.deepEqual((await warningsOf(rootDir)).warnings, []);
  // A local source at path . reads the same.
  const localDir = path.join(dir, 'local-project');
  await createGitRepo(localDir);
  const localRoot = path.join(localDir, '.compass');
  await memoryRoot(localRoot, [{ id: 'local-project', path: '.' }]);
  assert.deepEqual((await warningsOf(localRoot)).warnings, []);
});

test('the same project with no path: the repository is looked for at its id, and the warning says "path: ."', async (t) => {
  const dir = await tempDir(t);
  const repoDir = path.join(dir, 'brushd');
  await createGitRepo(repoDir);
  const rootDir = path.join(repoDir, '.compass');
  await memoryRoot(rootDir, [{ id: 'brushd', remote: 'https://github.com/example/brushd.git' }]);
  const { warnings } = await warningsOf(rootDir);
  assert.deepEqual(warnings.map((warning) => warning.code), ['repo-folder-missing']);
  assert.equal(warnings[0].message, `Repository "brushd" in project.yaml has no folder at ${path.join(repoDir, 'brushd')}: a lane can't bind a branch there. With no path, a repository is looked for at its id beside the memory root; give it a path relative to ${repoDir}, such as "path: ." for the repository that holds the memory root.`);
});

test('a container listed as a repository and holding the memory root, neither in git: both warnings', async (t) => {
  const dir = await tempDir(t);
  const container = path.join(dir, 'whimvy');
  await mkdir(container, { recursive: true });
  const rootDir = path.join(container, '.compass');
  await memoryRoot(rootDir, [{ id: 'whimvy', path: '.' }]);
  const { status, warnings } = await warningsOf(rootDir);
  assert.deepEqual(warnings.map((warning) => warning.code), ['memory-root-outside-git', 'repo-outside-git']);
  assert.equal(warnings[0].message, `The memory root ${rootDir} isn't in a git repository, so project memory keeps no history. Run git init there, or in a folder that holds it, to keep one.`);
  assert.equal(warnings[1].message, `Repository "whimvy" in project.yaml is at ${container}, which isn't in a git repository: a lane can't bind a branch there, and its files keep no history.`);
  const text = renderStatusText(status);
  assert.match(text, /\nWarnings:\n(- .+\n)*- The memory root .+ isn't in a git repository/);
  assert.match(text, /\n- Repository "whimvy" in project\.yaml is at .+, which isn't in a git repository/);
  // Warnings only: the Status line reads as it would without them, and status exits 0.
  const statusLine = (rendered) => rendered.split('\n').find((line) => line.startsWith('Status: '));
  assert.equal(statusLine(text), statusLine(renderStatusText({ ...status, versionControl: { status: 'ok', warnings: [] } })));
  const capture = captureIo();
  assert.equal(await runCli(['status', '--root', rootDir], capture.io, { cwd: container }), 0);
  assert.match(capture.stdout(), /isn't in a git repository, so project memory keeps no history/);
  const json = captureIo();
  assert.equal(await runCli(['status', '--root', rootDir, '--json'], json.io, { cwd: container }), 0);
  assert.deepEqual(JSON.parse(json.stdout()).versionControl.warnings.map((warning) => warning.code), ['memory-root-outside-git', 'repo-outside-git']);
});

test('a declared folder that is missing, or inside another repository: a warning each', async (t) => {
  const dir = await tempDir(t);
  await createGitRepo(path.join(dir, 'monorepo'), { 'packages/api/index.js': 'x\n' });
  const rootDir = path.join(dir, 'memory');
  await memoryRoot(rootDir, [
    { id: 'gone', remote: 'https://github.com/example/gone.git', path: 'not-cloned' },
    { id: 'api', remote: 'https://github.com/example/api.git', path: 'monorepo/packages/api' },
  ]);
  await createGitRepo(rootDir, {});
  const { warnings } = await warningsOf(rootDir);
  assert.deepEqual(warnings.map((warning) => warning.message), [
    `Repository "gone" in project.yaml has no folder at ${path.join(dir, 'not-cloned')}: a lane can't bind a branch there.`,
    `Repository "api" in project.yaml is at ${path.join(dir, 'monorepo', 'packages', 'api')}, which is inside the git repository at ${path.join(dir, 'monorepo')}, not its top level: a lane can't bind a branch there.`,
  ]);
});

test('the probe reads the same in another locale and ignores GIT_DIR and GIT_WORK_TREE (pass 1, R1.5)', async (t) => {
  const dir = await tempDir(t);
  const other = path.join(dir, 'other-repo');
  await createGitRepo(other);
  const container = path.join(dir, 'container');
  await mkdir(container, { recursive: true });
  const rootDir = path.join(container, '.compass');
  await memoryRoot(rootDir, [{ id: 'container', path: '.' }]);
  const names = ['LC_ALL', 'LANG', 'LANGUAGE', 'GIT_DIR', 'GIT_WORK_TREE'];
  const saved = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  Object.assign(process.env, { LC_ALL: 'fr_FR.UTF-8', LANG: 'fr_FR.UTF-8', LANGUAGE: 'fr', GIT_DIR: path.join(other, '.git'), GIT_WORK_TREE: other });
  let warnings;
  try {
    ({ warnings } = await warningsOf(rootDir));
  } finally {
    for (const name of names) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
  assert.deepEqual(warnings.map((warning) => warning.code), ['memory-root-outside-git', 'repo-outside-git']);
});

test('with git missing from PATH, one warning says nothing was checked', async (t) => {
  const dir = await tempDir(t);
  const rootDir = path.join(dir, 'memory');
  await memoryRoot(rootDir, [{ id: 'app', remote: 'https://github.com/example/app.git' }]);
  const saved = process.env.PATH;
  process.env.PATH = path.join(dir, 'no-tools');
  let warnings;
  try {
    ({ warnings } = await warningsOf(rootDir));
  } finally {
    process.env.PATH = saved;
  }
  assert.deepEqual(warnings, [{ code: 'git-unavailable', message: 'git wasn\'t found on PATH, so the repositories project.yaml lists and the memory root weren\'t checked for version control.' }]);
});
