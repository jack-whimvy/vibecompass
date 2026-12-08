import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runCli } from '../cli.js';

// D-433: a project manager's first sitting asks the owner for the review
// settings (item 1); the lessons that hold for any project move into the
// package's role text (item 3); and a dispatched builder stops at a command
// refused or given no verdict (item 4) and keeps the relay's and the go
// commands' names out of every command's text (item 5). Each test reads the
// text an owner's agents read: the rendered workflows/project-manager.md and
// context.md from a throwaway init.

function captureIo() {
  const out = [];
  const err = [];
  return {
    io: { stdout: { write: (chunk) => out.push(chunk) }, stderr: { write: (chunk) => err.push(chunk) } },
    stdout: () => out.join(''),
    stderr: () => err.join(''),
  };
}

let rendered = null;

async function renderedText(t) {
  if (rendered) return rendered;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'vibecompass-pm-lessons-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const capture = captureIo();
  const exitCode = await runCli([
    'init', '--name', 'Lessons Project', '--mode', 'local-only',
    '--repo', 'app=https://github.com/example/app.git', '--root', '.compass', '--with-workflow',
  ], capture.io, { cwd: tempDir });
  assert.equal(exitCode, 0, capture.stderr());
  const root = path.join(tempDir, '.compass');
  const role = await readFile(path.join(root, 'workflows', 'project-manager.md'), 'utf8');
  const context = await readFile(path.join(root, 'context.md'), 'utf8');
  rendered = { role, context };
  return rendered;
}

/** The text of one `## <heading>` section, up to the next level-2 heading. */
function section(markdown, heading) {
  const start = markdown.indexOf(`\n## ${heading}\n`);
  assert.notEqual(start, -1, `section ${heading} is there`);
  const rest = markdown.slice(start + heading.length + 5);
  const end = rest.search(/\n## /);
  return end === -1 ? rest : rest.slice(0, end);
}

/**
 * The one line of the context's builder workflow that starts with `prefix`:
 * after `## Builder workflow` and before `## Optional planning mode` (the
 * section holds the scratch files' templates, whose `## ` lines end a plain
 * section read early).
 */
function builderLine(context, prefix) {
  const start = context.indexOf('\n## Builder workflow\n');
  const end = context.indexOf('\n## Optional planning mode\n');
  assert.ok(start !== -1 && end > start, 'the builder workflow is there');
  const lines = context.slice(start, end).split('\n').filter((candidate) => candidate.startsWith(prefix));
  assert.equal(lines.length, 1, `one builder workflow line starts ${JSON.stringify(prefix)}`);
  return lines[0];
}

test('the role text asks for the review settings at the first sitting, after the review rule', async (t) => {
  const { role } = await renderedText(t);
  const settings = section(role, 'The review settings');
  assert.ok(role.indexOf('\n## The review rule\n') < role.indexOf('\n## The review settings\n'));
  assert.ok(role.indexOf('\n## The review settings\n') < role.indexOf('\n## Checking a close report\n'));
  assert.match(settings, /At your first sitting in a project, before the first build prompt, and whenever `vibecompass review-settings --root \.compass` \(or the review line of `vibecompass dispatch check --root \.compass`\) shows the check or the cap taken from the package's default, ask the owner to choose them/);
  assert.match(settings, /`warn` \(the default\): a failing review record is reported in the note, and the lane closes anyway/);
  assert.match(settings, /`block`: close-session refuses to close, and writes nothing, until each finding is resolved, or the owner defers it or overrides the check with a reason/);
  assert.match(settings, /`off`: no check runs; the note still gets its `## Review` section/);
  assert.match(settings, /the cap \(3 by default\): how many review passes run before the builder stops and the owner chooses/);
  assert.match(settings, /In a dispatched lane, `warn` lets the close go's turn close with findings open, `block` stops that turn for the owner, and `off` never checks\./);
  assert.match(settings, /Recommend one\. With a reviewer in every lane, and above all with the dispatch, `block` is the one setting under which a lane can't close past an open finding by itself\./);
  assert.match(settings, /Set the owner's choice in a short lane of your own with `vibecompass review-settings --root \.compass --check <warn\|block\|off> --round-cap <n>`, writing both even when they equal the defaults, so `project\.yaml` records the choice and a later sitting doesn't ask again\./);
});

test('the role text\'s build prompts carry the lessons that hold for any project', async (t) => {
  const { role } = await renderedText(t);
  const prompts = section(role, 'Build prompts');
  assert.match(prompts, /any files the lane must never open; and that the lane prints no token value, credential, or identifying id \(Operating rules\)\./);
  assert.match(prompts, /A test suite that can run past the builder's shell time limit runs in parts, each in the foreground\./);
  assert.match(prompts, /A lane that runs mutation checks commits its work first, and never undoes a mutant with a checkout of a file that holds uncommitted work\./);
  assert.match(prompts, /how the review runs \(by hand, with the owner starting each reviewer; through the review relay; or dispatched, with the relay following each mark\)/);
  assert.match(prompts, /A lane whose decision is reviewed before its code spends passes on the decision, so plan them within the cap\./);
  // Pass 1, R1.4: what the work under review changed, earlier rounds' included.
  assert.match(prompts, /Each mark names with `--path` every file outside the lane's worktrees that the work under review changed, such as docs, decisions, and the plan, earlier rounds' files included, since a mark covers only the paths it names\./);
  // The founder's addition after pass 1's relayed turn refused a commit whose
  // message held close-session's name (2026-12-08).
  assert.match(prompts, /\nA dispatched builder writes each commit message to a file for `git commit -F`, since a relayed builder turn refuses any command whose text holds `close-session` or another pattern from its deny list\.\n/);
  assert.match(prompts, /close-session lists under Decisions made only what `--decision "D-<n> — <title>"` passes, and under Models used only what `--model` passes, one for the builder and one for each reviewer; `start-session` takes no title, and close-session's stays short\./);
});

test('the role text\'s dispatch section carries the lessons that hold for any project', async (t) => {
  const { role } = await renderedText(t);
  const dispatch = section(role, 'The dispatch');
  // The readiness check comes first, before the go.
  assert.match(dispatch, /^\n?With the owner's go[^\n]*\n- \*\*Before a project's first go,\*\* run the read-only `vibecompass dispatch check --root \.compass`, and take what it reports missing to the owner before you prepare a lane start\. Adding the ask rules and choosing the review settings stay the owner's choices\.\n/);
  assert.match(dispatch, /An answer takes the lane start's mode and effort levels when it names none, but not its reviewer or the relay's time limits \(`--reviewer-timeout`, `--relay-builder-timeout`\), so every go that should have the relay follow names the reviewer, its model, and those limits again\./);
  assert.match(dispatch, /In `default` or `acceptEdits`, a lane start needs `--allow` with a rule for `start-session`, and a close go one for `close-session`, unless the project already allows them; the lane's own `ready-for-review`, `review-check`, `list-sessions`, and `lane-env` are allowed in every mode\./);
  assert.match(dispatch, /\*\*The prompt of a dispatched lane\*\* gives each search it asks for as `grep -f` with a pattern file, and has a close-session whose text must hold the relay's or a go command's name run from a script that runs close-session only\. The builder keeps those names out of every command's text and stops at a refused command, or one auto mode gives no verdict, rather than trying another way \(`\.compass\/context\.md` › Builder workflow\)\./);
  assert.match(dispatch, /Report each stop from what the wait prints and the run's record, never from the builder's last message alone\./);
  assert.match(dispatch, /The wait exits 0 when it printed a stop the run recorded, whatever its kind, 2 at its own `--timeout`, and 1 when it found no recorded stop to print; then read the run's record\. `vibecompass dispatch recover --root \.compass --session <lane-id>` settles a run that ended without recording one, and never sends a signal\./);
  assert.match(dispatch, /A process the builder left running keeps the lane reserved, and the stop names it: leave it to the owner\./);
});

test('the role text has refusals counted from the run\'s record when it checks a close report', async (t) => {
  const { role } = await renderedText(t);
  assert.match(section(role, 'Checking a close report'), /Your report lists every go and which of the two established it\. Take a dispatched lane's refusals from the stops the wait printed and the run's record; a builder's own count can miss one\./);
  // Pass 1, R1.5: the record doesn't count no-verdict answers.
  assert.match(section(role, 'Checking a close report'), /The record doesn't count auto mode's no-verdict answers, so take those from the builder's transcript, read only, when the count matters, or say you couldn't check them\./);
});

test('the role text\'s operating rules keep secrets and ids unprinted and start each owner line with an absolute cd', async (t) => {
  const { role } = await renderedText(t);
  const rules = section(role, 'Operating rules');
  assert.match(rules, /- \*\*Never print token values, credentials, or identifying ids\*\* \(user, account, project, or installation ids, emails, logins, IP addresses\) read from a database, a log, a file, or an API, and have each prompt say so\. A check that must match an id reads it into a variable and prints only whether it matched\./);
  assert.match(rules, /- \*\*Start each `!` line you give the owner with an absolute `cd`\*\* to the folder it must run in\./);
});

test('context.md\'s builder workflow stops a dispatched turn, relayed ones in its run included, at a command refused or given no verdict', async (t) => {
  const { context } = await renderedText(t);
  const line = builderLine(context, '- in a dispatched turn, a relayed turn inside a dispatched run included');
  // Pass 1, R1.3: dispatched runs only, as the decision says; a relay run
  // from a terminal has its own stops.
  assert.match(line, /^- in a dispatched turn, a relayed turn inside a dispatched run included: when Claude Code refuses a command, or auto mode gives it no verdict, stop and report it in your last message \(the command, the refusal's reason or that no verdict came, and why you needed it\)\. Don't send it again, with another tool, or in another spelling, even where your prompt names another form for it; the owner's next go says how to go on\./);
});

test('context.md\'s builder workflow keeps the relay\'s and the go commands\' names out of every command\'s text', async (t) => {
  const { context } = await renderedText(t);
  const line = builderLine(context, '- in a dispatched turn, a relayed turn inside a dispatched run included');
  const names = ['review', 'relay'].join('-');
  const goNames = ['start', 'answer'].map((action) => `dispatch ${action}`);
  assert.ok(line.includes(`Never put the relay's or the go commands' names (\`${names}\`, \`${goNames[0]}\`, \`${goNames[1]}\`) in a command's text: Claude Code's rules match them as words of any shell command, with quotes removed, and the refusal stops your turn.`));
  assert.ok(line.includes('Edit text that holds them with your file-editing tool, search for them with `grep -f` and a pattern file you write with your file-writing tool, commit a message that holds them with `git commit -F`, and, in the turn of the owner\'s close go, run a close-session whose text must hold one from a script under the lane temp dir that runs close-session and nothing else. A command whose text holds no name may touch any file'));
});

test('context.md\'s builder dispatch bullet gives the lane start turn its lane variables and ends every process', async (t) => {
  const { context } = await renderedText(t);
  const line = builderLine(context, '- the owner may also start you headless');
  assert.ok(line.includes('Keep scratch you need in a later turn in the lane temp dir (`lane-env`); the turn that opens the lane starts before the lane exists, so it has no lane variables: after `start-session`, take the port and temp dir from `vibecompass lane-env --root .compass --session <lane-id>`.'));
  assert.ok(line.includes('End every process you start before your turn ends: one still running keeps the lane reserved and stops the run.'));
});

// Pass 1, R1.2 and R1.7: the root is named, and quoted when it holds a
// space, so each rendered command is one the owner's agent can run as given.
test('the rendered commands name a root with a space as one shell word', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'vibecompass-pm-lessons-space-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const capture = captureIo();
  assert.equal(await runCli([
    'init', '--name', 'Spaced Project', '--mode', 'local-only',
    '--repo', 'app=https://github.com/example/app.git', '--root', 'Project Memory', '--with-workflow',
  ], capture.io, { cwd: tempDir }), 0, capture.stderr());
  const root = path.join(tempDir, 'Project Memory');
  const role = await readFile(path.join(root, 'workflows', 'project-manager.md'), 'utf8');
  const context = await readFile(path.join(root, 'context.md'), 'utf8');
  const settings = section(role, 'The review settings');
  assert.ok(settings.includes("`vibecompass review-settings --root 'Project Memory'` (or the review line of `vibecompass dispatch check --root 'Project Memory'`)"));
  assert.ok(settings.includes("`vibecompass review-settings --root 'Project Memory' --check <warn|block|off> --round-cap <n>`"));
  assert.ok(section(role, 'The dispatch').includes("run the read-only `vibecompass dispatch check --root 'Project Memory'`"));
  assert.doesNotMatch(role, /--root Project Memory/);
  assert.ok(builderLine(context, '- the owner may also start you headless').includes("`vibecompass lane-env --root 'Project Memory' --session <lane-id>`"));
  // Pass 2, R2.1: the Workflow defaults lines name the root too.
  assert.ok(context.includes("`vibecompass review-settings --root 'Project Memory' --check <warn|block|off>` changes it\n"));
  assert.ok(context.includes("`vibecompass review-settings --root 'Project Memory' --round-cap <n>` changes it\n"));
});
