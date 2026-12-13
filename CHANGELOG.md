# Changelog

Entries before 0.18.0 cite decisions by number. Those decisions are in the
VibeCompass project's own decision log, which is private, not in your
project's log. From 0.18.0 on, entries state each rule without a number, as the
package's installed text, command output, and help do.

## 0.20.4 - 2026-12-12

A reviewer and safety patch: the relay accepts Codex 0.177.3 beside 0.171.0,
the Codex reviewer runs with more of Codex's tools turned off and approval
`never`, and on macOS the keychain and browser helpers start from `/usr/bin`.

Upgrading: the relay accepts Codex 0.177.3 as well as 0.171.0 as soon as you
upgrade, so you can update Codex to 0.177.3 and name `gpt-6.3-astra`, which
its model catalog lists with `xhigh` among its levels, as the reviewer's
model; update Codex when no relay run is in progress, since a run checks the
installed version before each reviewer turn. Versions stay exact: any other
version, one between the two included, is still refused before launch. Each
version now starts only with the model it was checked with, 0.171.0 with
`gpt-6.2-astra` and 0.177.3 with `gpt-6.3-astra`, so change
`--reviewer-model` in the same step as Codex: another model, or none, is
refused before the reviewer starts, at a go and before each reviewer turn.
The Codex reviewer's new launch applies from the next reviewer turn, on either
version; a reviewer thread started under another Codex version or an earlier
core's launch is not resumed, so the first pass after you upgrade the core or
update Codex starts a fresh thread. On
macOS, the keychain and the sign-in link's opener start from `/usr/bin` as
soon as you upgrade, and nothing you stored changes. A root's next
`refresh-workflow --dry-run`, then `--apply`, changes only the `npx`
fallback in `workflows/docs-review.md`, which moves to 0.20.4, the package
stamp in `project.yaml` with `--update-package-stamp`, and `state/`;
`context.md`, the other workflow guides, the READMEs, and the managed agent
blocks don't change.

- **Codex 0.177.3 as the reviewer, on macOS.** It passed the relay's
  read-only checks, fresh and resumed, on `gpt-6.3-astra`: no hook, MCP
  server, notify program, or account app from a user or a committed project
  configuration ran; every write was refused under a read-only sandbox; and
  the effort a run names reached each turn. A refusal now lists both
  versions. The Claude Code reviewer is still unlisted.
- **The Codex reviewer holds only reading tools, or bounded ones.** Codex's
  current models give a reviewer turn tools beyond reading the project. Its
  launch, fresh and resumed and on both versions, now turns off goals, image
  generation, the sleep tool, and the sub-agent feature, turns web search
  off, and sets approval to `never`, so no reviewer turn or sub-agent can ask
  to escalate (Codex 0.177.3 otherwise runs it as `on-request`), and takes
  away a sub-agent's own choice of model and effort, so a sub-agent runs on
  the reviewer's model. The tools no setting turns off stay, each bounded:
  sub-agents, which keep the read-only sandbox, these settings, and the
  reviewer's model; asking the user, which no one answers in a
  headless run; `apply_patch`, which the read-only sandbox refuses; the
  clock; and the MCP resource tools, with no MCP server loaded. Both listed
  versions, each with its model, passed checks that read each turn's tools
  and approval and probe `apply_patch`, asking the user, and a sub-agent's
  write.
- **Each Codex version is listed with the model its checks ran on.** A
  model's own settings decide the reviewer's tools, so the relay starts
  0.171.0 only with `gpt-6.2-astra` and 0.177.3 only with `gpt-6.3-astra`;
  another model, or a launch that names none, is refused before the reviewer
  starts, and the refusal lists the pairs.
- **A reviewer thread resumes only under the version and launch that started
  it.** After a Codex update, or an upgrade of the core, the next pass starts
  a fresh reviewer thread.
- **macOS helpers at fixed paths.** The macOS Keychain helper is
  `/usr/bin/security` and the sign-in link opens with `/usr/bin/open`,
  neither looked up through PATH any more, so a program placed earlier on
  PATH can't run in their place or receive the token. Linux still finds
  `secret-tool` and `xdg-open` through PATH, and Windows starts no keychain
  helper and opens the link as before.
- **The readiness check's relative-entry rule names its platform.** As in
  0.20.3: on macOS and Linux, with a relative entry on PATH, `dispatch check`
  run outside the tooling root looks nothing up and isn't ready; on Windows,
  where the dispatch doesn't run, it looks the tools up as before. 0.20.3's
  README and entry stated the rule without its platform.

## 0.20.3 - 2026-12-08

A dispatch patch: a read-only readiness check before a project's first go,
a reviewer refusal that names the install it ran, `review-settings --check`,
and the project manager's first-sitting review settings and role lessons.

Upgrading: the commands' changes work as soon as you upgrade, and a lane
runs as it did; the project manager guide's and `context.md`'s new text
reaches a project at its next `refresh-workflow --apply`, below, and until
then agents read the text they had. `vibecompass dispatch check` is new and only reads: it exits 0 when
the dispatch can run in the project and 1 with what's missing, and you run
it from the project's tooling root, since from another folder, with a
relative entry on PATH, it looks nothing up and isn't ready. When the relay
or the dispatch refuses a Codex version, the refusal now names the install
that ran and lists every other one by path, never run. `dispatch ask-rules`
also says which of your Claude Code settings files hold its six rules,
reading only their ask lists. `status` gains warnings, and still exits 0,
when a listed repository's folder is missing or isn't a git repository's top
level, or when the memory root is in no git repository; a single-repository
project whose memory root sits inside its repository gets the first until
its entry in `project.yaml` gains `path: .`. `review-settings --check
<warn|block|off>` sets the review check; it and `--round-cap` now refuse,
writing nothing, a `project.yaml` whose top level, `metadata`,
`metadata.workflow`, or `metadata.workflow.review` isn't a mapping, which
`--round-cap` used to replace. The package's defaults don't change. The
project manager guide asks you for the review check and cap at its first
sitting and carries the lessons that hold for any project, and `context.md`
has a dispatched builder stop at a refused or unjudged command, keep the
relay's and the go commands' names out of every command's text, read its
lane variables with `lane-env --root`, and end its processes before its turn
ends. An agent file with text after its managed block stops gaining a blank
line at each write. A past-cap go's turn asks for a `--path` for every file
outside the lane's worktrees that the work changed. A root's next
`refresh-workflow --dry-run`, then `--apply`, changes `context.md` (the
Workflow defaults lines for the check and the cap, which now name
`review-settings --check` and `--round-cap` with the root; the builder's
dispatch bullet; and a new bullet on refused commands and the names),
`workflows/project-manager.md` (The review settings, the moved lessons, the
commit-message line, and the answer go's past-cap line), the `npx` fallback
in `workflows/docs-review.md`, which moves to 0.20.3, the package stamp in
`project.yaml` with `--update-package-stamp`, and `state/`. The other
workflow guides, the READMEs, and the managed agent blocks don't change, and
lifecycle commands write their project facts as 0.20.2 does.

- **`review-settings --check <warn|block|off>`.** The command sets
  `metadata.workflow.review.check` as `--round-cap` sets the cap: under the
  memory-root lock, every other key kept, a value already in `project.yaml`
  writing nothing, and a value other than `warn`, `block`, or `off` refused
  before anything is written. Give both flags to set both in one write. After
  a write it says that `close-session` and `review-check` use the new check at
  once. With no flag it prints what it printed before, with `(default)` after
  a check that comes from the package's default, and `--json` adds
  `check_source` beside `round_cap_source`. `context.md`'s Workflow defaults
  line for the check names the flag, and it and the cap's line name the
  memory root. The defaults don't change, and
  `refresh-workflow` still writes no `review:` block. Both flags now refuse,
  writing nothing, when the file's top level, `metadata`, `metadata.workflow`,
  or `metadata.workflow.review` holds something other than a mapping, instead
  of replacing it, and a value already held returns at once without rewriting
  the file.
- **The project manager asks for the review settings at its first sitting.**
  `workflows/project-manager.md` gains The review settings: before its first
  build prompt in a project, and whenever either setting comes from the
  package's default, the project manager explains `warn`, `block`, `off`, and
  the cap in plain words, with what each means for a dispatched lane,
  recommends one, and sets your choice in a short lane of its own, writing
  both keys so a later sitting doesn't ask again.
- **The project manager's role text carries lessons that hold for any
  project.** Build prompts: how the review runs; passes planned for a lane
  whose decision is reviewed before its code; a `--path` on each mark for
  every file outside the lane's worktrees that the work under review changed,
  earlier rounds' included; a long test suite run in parts, each in the
  foreground; mutation checks after a commit; close-session's `--decision` and
  `--model`; and each commit message of a dispatched builder written to a file
  for `git commit -F`, since a relayed builder turn refuses any command whose
  text holds `close-session` or another pattern from its deny list. The dispatch: `dispatch check`
  before a project's first go; an answer doesn't take the lane start's
  reviewer or the relay's time limits; `--allow` for `start-session` and
  `close-session` outside `auto`; prompts that give searches as `grep -f`;
  stops reported from the wait and the run's record; the wait's exit status
  and `dispatch recover`; and a process the builder left running. Checking a
  close report: refusals counted from the run's record, and no-verdict
  answers, which the record doesn't count, from the builder's transcript.
  Operating rules: no token values, credentials, or identifying ids printed;
  and each `!` line starting with an absolute `cd`. The guide's commands now
  quote a memory root that needs it, such as one with a space.
- **A dispatched builder stops at a refused or unjudged command.**
  `context.md`'s builder workflow has a dispatched builder, its relayed turns
  in the run included, stop and report when Claude Code refuses a command or auto mode gives it no verdict,
  and never send it again with another tool or spelling. It keeps the relay's
  and the go commands' names out of every command's text (edits with its
  file-editing tool, searches with `grep -f` and a pattern file, commits with
  `git commit -F`, and, in the close go's turn, a close-session that must
  hold a name run from a script that runs only close-session); a command with
  no name in its text may touch any file. It also says that the turn that
  opens a lane has no lane variables, so the builder reads them with
  `lane-env --root <root> --session <lane-id>`, and that the builder ends
  every process it starts before its turn ends. An install gets the role text
  at its next `refresh-workflow --apply`.
- **A readiness check for the dispatch.** `vibecompass dispatch check
  [--root <path>]` says, in one read-only command, whether the dispatch can
  run in a project with the Codex reviewer: the platform (macOS); the
  `claude` the OS runs, with its path and version, against the dispatch's
  minimum and the newest version checked; the `codex` the OS runs the same
  way, and whether its version is listed; every other install of each by
  path, never run, with how to check one with its own `--version`; which of
  your Claude Code settings files hold the six ask rules; and the review
  check and cap, each with where it comes from. It exits 0 when the dispatch
  can run here and 1 with a last line naming what's missing. Missing ask
  rules and the default review settings are reported and never make it fail,
  since both are your choice. It records nothing, writes nothing, and runs
  anywhere, inside a dispatched turn too; it isn't a go. Run without
  `--root` next to a lane marker it can't read, it says so and isn't ready.
  It looks the tools up from the project's tooling root, where the dispatch
  starts them. Run it from there: when PATH has a relative entry (an empty
  one included) and you run it from another folder, it looks nothing up and
  runs nothing, since such an entry resolves from the folder a command runs
  in; it says so, names the tooling root to run it from (and to give the go
  from), and isn't ready. The same folder reached by another path, such as a
  link or macOS's `/System/Volumes/Data` spelling, counts as the tooling
  root. On Windows, where the dispatch doesn't
  run, it finds the tools as Windows' own search does (the current folder,
  then each PATH entry, with `.com` then `.exe`) and prints the command to
  check another install in PowerShell's form. A start that fails at once,
  such as one with too large an environment, is reported as the start's
  failure, not as a PATH entry to fix, and no install is advised then. From
  the tooling root, a relative PATH entry is read as written, as the OS
  reads it, and the command it suggests for checking an install there runs
  it as written from that folder.
- **The reviewer version refusal names the file it ran.** When the relay or
  the dispatch refuses a Codex version that isn't listed, or one whose
  version can't be read, the message now names the path of the `codex` that
  ran, every other `codex` on PATH by path (its version not read, since only
  the install the OS runs is ever run), and the fix: check another with its
  own `--version`, and if one is listed put its folder ahead on PATH, or
  install a listed version first on PATH. A `codex` that is on PATH but
  can't start, such as a script whose interpreter is missing, is named as
  such instead of "wasn't found on PATH"; when a working one follows it, the
  OS runs that one, as before. PATH is walked as the OS walks it, each file
  started in turn until one starts, and where the OS's own search would
  stop (a PATH entry it can't look in, such as a link loop), this one stops
  too and says so. The relay's and the dispatch's version check use the same
  walk, so the version checked and the path a refusal names come from one
  run of the tool. The suggested `--version` command quotes a path with
  spaces. Before, the refusal named only
  the version, so a second install earlier on PATH had to be found by hand.
- **`dispatch ask-rules` says which settings files already hold the rules.**
  After the rules it prints one line each for your user settings
  (`~/.claude/settings.json`, or `settings.json` in `CLAUDE_CONFIG_DIR` when
  that is set) and the project's `.claude/settings.json` and
  `.claude/settings.local.json` in the tooling root: all six, which ones are
  missing, not there, or can't be read, with the reason. It reads only each
  file's `permissions.ask` list, prints nothing else from them, and still
  writes no settings. A rule is matched by its exact text; managed settings
  and a `--settings` file aren't read. Only a regular file of at most 1 MiB
  is read, so a pipe or device in a settings file's place can't hold the
  command.
- **`status` warns about version control.** It warns when a repository
  `project.yaml` lists has no folder where the package looks for it (beside
  the memory root, at its `path`, else at its id) or that folder isn't a git
  repository's top level, and when the memory root is in no git repository,
  so project memory keeps no history. A repository listed with no `path` is
  looked for at its id; a single-repository project whose memory root sits
  inside its repository gets the warning until the entry gains `path: .`,
  which the warning suggests. These are warnings only: `status` still exits
  0, its `Status:` line is unchanged, and `--json` lists them under
  `versionControl.warnings`. The check ignores `GIT_DIR` and `GIT_WORK_TREE`
  and reads git in one language, so it reads the same in every locale.
- **The managed block keeps the gap after it.** Rewriting an agent file whose
  managed block has other text after it, such as another tool's rules in an
  `AGENTS.md`, added one blank line between the block and that text on every
  write. The gap now stays as it was, so a second write changes nothing, and
  a gap you trimmed by hand reads as current in `status` and a
  `refresh-workflow --dry-run`, also with spaces after the end marker. A file
  with nothing after the block is written exactly as before.
- **A past-cap go's turn asks for every changed file.** The fixed line in the
  turn of `dispatch answer --past-cap` now asks the builder to mark with the
  same `--root` and `--session` as its last mark and a `--path` for every
  file outside the lane's worktrees that the work under review changed, such
  as docs, decisions, and the plan. It used to ask for the last mark's paths,
  which could leave out files the round changed after that mark.
- **The past-cap lines say when the builder answers.** The help's
  `--past-cap` lines, for `dispatch answer` and for the relay, and the
  project manager guide's line on the answer go now say that the builder
  answers a pass past the cap only when it leaves findings; a clean pass
  ends the run, as 0.20.2's notes said.

## 0.20.2 - 2026-12-05

A dispatch patch: one go for a pass past the review cap, and the package's
own tests passing inside a relayed builder turn.

Upgrading: everything here works as soon as you upgrade, and a dispatched
lane below the review cap runs as it did. Once a dispatched lane has run as
many passes as the cap, `dispatch answer --past-cap`, taken only with a
reviewer, is the go for exactly one pass past it: the pass after those in the
log when you gave the go. Its turn has the builder answer what waits for it
and mark the round again, and the relay inside the run then runs that one
pass and stops: at once when the pass is clean, and after the builder's
answer to it when the pass leaves findings. Below the cap the flag is
refused with nothing recorded, and so is the flag with no reviewer, with
`--close`, on `dispatch start`, or on a lane that isn't open or whose review
log doesn't parse. A stop at the cap with a finding waiting
for the reviewer now prints that go as its first choice, with the stopped
run's reviewer, model, and effort where its go named them (after a go that
named no reviewer, it prints `codex` and a `<model>` for you to fill in);
below the cap, or with nothing waiting for
the reviewer, stops read as before. `review-relay --past-cap` in a terminal
still works as before, with two corrections: when the cap is raised, while
the builder answers a pass past it, to more than the passes the lane has run,
the stop says the go is used up and offers an ordinary relay run, instead of
offering another pass past the cap; and a past-cap run whose review log no
longer holds the passes its go was recorded on runs no pass. `npm test` now
passes inside a relayed builder turn: only the tests changed, and the turn's
block on pushes is unchanged. A root's next `refresh-workflow --dry-run`,
then `--apply`, changes one bullet of the builder's workflow in `context.md`
(a past-cap go's turn), two lines of `workflows/project-manager.md` (the cap
on rounds and the answer go), the `npx` fallback in
`workflows/docs-review.md`, which moves to 0.20.2, the package stamp in
`project.yaml` with `--update-package-stamp`, and `state/`. The other workflow
guides, the READMEs, and the managed agent blocks don't change, and lifecycle
commands write their project facts as 0.20.1 does.

- **One go for a pass past the cap (dispatch).** `dispatch answer` takes
  `--past-cap` with a reviewer: once a dispatched lane has run the cap's
  passes, that one go covers one pass past it. Its turn carries your text and
  a fixed line saying the go is for one pass past the cap; the builder answers
  any finding that waits for it and runs `ready-for-review`, again even over a
  mark that still stands and with the paths its last mark named, and the
  relay inside the run then runs exactly one
  pass, with the `another round` owner line `review-relay --past-cap` writes,
  and stops: at once when the pass is clean, or, when it leaves findings,
  after the builder's answer to it. A
  turn that ends without a new mark runs no pass. The go covers the one pass
  it names, the pass after those in the log when the go was given: if the log
  holds another count when the relay starts, or when it reads the log to
  start the reviewer, no pass runs. Below the cap the go is
  refused with nothing recorded, as `review-relay --past-cap` is, and so is
  the flag with no reviewer, with `--close`, or on `dispatch start`. The go's
  record keeps the flag, and the run's line and the note's `Go:` line say
  `one pass past the cap` where an ordinary go names its ceiling. Before this,
  a dispatched lane at the cap needed a go to mark the round and then your own
  `review-relay --past-cap` run in a terminal.
- **Stops at the cap print that go.** When a dispatched lane has run the cap's
  passes and a finding waits for the reviewer, a stop prints the past-cap go
  first, with the stopped run's reviewer, model, and effort where its go named
  them (otherwise `codex` and a `<model>` to fill in): the cap stop, which still also prints the relay's own `--past-cap`
  command, since a mark waits there; a builder's turn that ended without a new
  mark; and a marked round whose go named no reviewer, where the relay command
  now carries `--past-cap` instead of one that would stop at the cap at once.
  Below the cap, and with nothing waiting for the reviewer, every stop reads
  as before, and a relay run in a terminal keeps its own stops. Two
  corrections reach `review-relay --past-cap` in a terminal too, since both
  run the same loop: when the cap is raised, while the builder answers a pass
  past it, to more than the passes the lane has then run, the lane is below
  the cap, so the stop says the go is used up and offers an ordinary relay
  run, instead of calling the next pass past the cap and printing
  `--past-cap` again (a cap raised to no more than the passes run leaves the
  lane at the cap, and that stop is unchanged); and a past-cap run refuses,
  with no pass, when the log it reads for the reviewer no longer holds the
  passes its go was recorded on.
- **Role text.** The builder's workflow says what a past-cap go's turn asks of
  it (the rule at the cap itself is unchanged: stop and report, and never ask
  for the pass), and the project manager's workflow lists the flag with the
  answer go and among the owner's choices at the cap. A root's next
  `refresh-workflow --dry-run`, then `--apply`, changes `context.md` and
  `workflows/project-manager.md` accordingly.
- **The suite passes inside a relayed builder turn.** A relayed turn's
  environment rewrites every push URL so that no push leaves the turn, which
  failed `start-session`'s upstream tests, whose setups pushed to local bare
  repositories, and the relay loop test, which expected only the relay's own
  six rewrites. Those setups no longer push (the bare repository fetches from
  the test's clone), the loop test counts the relay's rewrites on top of the
  environment's, and one test file runs both under the exact environment a
  relayed turn gets. Test-only: the push block and every builder turn's
  environment are unchanged.

## 0.20.1 - 2026-12-04

A dispatch patch: a per-run reasoning effort for the relay's reviewer and a
dispatched builder, `dispatch wait`'s exit status, and rules for the relay
and the go commands that match running them.

Upgrading: everything here works as soon as you upgrade, and a lane whose
gos name no level runs as it did. With the Codex reviewer, `review-relay`,
`dispatch start`, and `dispatch answer` take `--reviewer-effort <level>`: one
of the levels the reviewer's model lists in the installed Codex's bundled
catalog (`codex debug models --bundled`), checked before anything starts.
`dispatch start` and `dispatch answer` take `--builder-effort` with one of
Claude Code's five levels, `low`, `medium`, `high`, `xhigh`, or `max`. With no
level named, the relay and a lane start run the reviewer at its model's
default and the dispatched builder on your own Claude Code settings, while a
`dispatch answer` takes the lane start's levels, so name a level on the
answer to change it for that run. `dispatch wait` exits 0
whenever it printed a stop the run recorded, 2 at its own `--timeout`, and 1
only when there was no recorded stop to print, so a script that read 1 as an
ordinary stop now reads 0. `vibecompass dispatch ask-rules` prints six ask
rules, which match running the relay and the go commands, in place of 0.20.0's
three (`Bash(*review-relay*)`, `Bash(*dispatch start*)`, and
`Bash(*dispatch answer*)`), which match any text that holds the words, a file
path such as `review-relay.md` included. If you added the three, replace them
with the six in your own Claude Code settings; the package writes no
settings. A root's next `refresh-workflow --dry-run`, then `--apply`, changes
only the `npx` fallback in `workflows/docs-review.md`, which moves to 0.20.1,
the package stamp in `project.yaml` with `--update-package-stamp`, and
`state/`. `context.md`, the other workflow guides, and the managed agent
blocks don't change, and lifecycle commands write their project facts as
0.20.0 does.

- **The reviewer's effort.** `review-relay`, `dispatch start`, and
  `dispatch answer` take `--reviewer-effort <level>`, passed to the Codex
  reviewer as `model_reasoning_effort` on fresh and resumed turns. The relay
  still starts Codex without your own Codex settings, so with no level named
  a reviewer runs at its model's default (low for several current models in
  Codex 0.171.0's catalog). The level must be one the model lists in the
  installed Codex's bundled catalog (`codex debug models --bundled`, which uses
  no network and runs no model turn); any other stops before anything is
  recorded or started, naming the levels the model takes. A relayed pass names
  the level it asked for, and each relay command a stop prints carries it. The
  Claude Code reviewer, which has no listed version, takes no level.
- **The dispatched builder's effort.** `dispatch start` and `dispatch answer`
  take `--builder-effort <low|medium|high|xhigh|max>`, passed as Claude Code's
  `--effort` to every builder turn of the run, relayed turns included. Claude
  Code runs an unknown level at its default with only a warning, so the
  dispatch refuses one before anything is recorded or started. With none named,
  the builder follows your own Claude Code settings. A relay run in a terminal
  keeps its builder launch.
- **Answers keep the lane start's levels.** An answer that names no level
  takes the lane start's, as `--mode` does; a level an answer names holds for
  its own run. `--reviewer-effort` needs a reviewer in the same go. The
  "Dispatched run" line and the note's `Go:` lines name the levels, a relay
  go run in a terminal included, whether or not a pass followed it.
- **`dispatch wait`'s exit status.** It exits 0 whenever it printed a stop the
  run recorded, whatever the stop (a question, a refusal, a lane that wasn't
  opened, a turn left running outside its group), 2 at its own `--timeout`, and
  1 only when there was no recorded stop to print: no such run, or a run whose
  process ended without recording one. A project manager's background wait no
  longer reads as a failed command on an ordinary stop.
- **The rules for the relay and the go commands match running them.** The
  dispatched builder's deny lists and the ask rules `dispatch ask-rules` prints
  now match the command's words as words of the command line
  (`Bash(* review-relay)` and `Bash(* review-relay *)`, and the same for
  `dispatch start` and `dispatch answer`) instead of any text that holds them,
  so a builder can name, read, stage, and test the relay's own files. Every
  spelling of the CLI still matches, alone or in a compound command. Claude
  Code removes quotes before it matches a rule, so a search whose pattern is
  exactly the words is still refused, quoted or not. In a dispatched or relayed
  turn the run counts a quoted search's refusal as an ordinary one, and a bare
  one's, which the package's own check also matches, as a step out of bounds
  that stops the run. `dispatch ask-rules` says the same: a path that names
  the words doesn't ask, a search that holds them as a separate word still
  does, quoted or not, and only the package's own check of a refusal reads
  the raw text. If you added the earlier ask rules, replace them with the ones
  `dispatch ask-rules` prints now.
- Tests: the inline-masking bound reads CPU time, and two push stall tests
  time their budget from the stalled request, so a loaded machine doesn't fail
  them; the push tests remove the temporary roots they make; and `npm test`
  run inside a dispatched or relayed builder turn hides the turn's markers
  from the code under test while the suite's processes still show them to the
  process table, so the dispatch keeps finding them as the turn's; it then
  waits for any process a test left behind, carrying the turn's marker while
  it does: inside a builder turn with no limit, holding Ctrl-C, SIGTERM, and
  SIGHUP until they end, and elsewhere for up to two minutes before it fails the run
  naming them.

## 0.20.0 - 2026-12-01

A dispatch release: on the owner's own go, from the project manager's
conversation, the package starts a lane's builder headless, sends it the
owner's answers, and lets the review relay follow.

Upgrading: `vibecompass dispatch` works as soon as you upgrade, on macOS
only. A dispatched builder needs Claude Code 2.1.330 or later; a relay run in
a terminal keeps its launch and its 2.1.318 minimum. A go is your own `!`
line, or Claude Code's permission dialog on the exact command:
`vibecompass dispatch ask-rules` prints three ask rules for you to add to your
own Claude Code settings, so that the agent's own attempt at a go raises the
dialog; the package writes no settings. A project that never dispatches sees
four changes. `ready-for-review` says what it read: the handoff and review-log
lines are marked as reads, and each worktree line says whether anything is
staged and how many tracked and untracked files it read. The review relay
names a usage limit as the reason it stopped. A relayed builder turn may run
the lane's own commands in every builder mode, gets the lane's port and temp
dir, and is told to re-mark with the CLI the relay runs. And a relay turn
counts as running until no process it started is left, not only its process
group: Claude Code runs each Bash command in a group of its own, so a command
a turn leaves running, such as a dev server, now stops the relay with the lane
reserved and names it; let it finish or stop it, then run
`review-relay --recover`. In a project that
dispatches, `close-session` and a relay in a terminal refuse while a
dispatched run is live or left a run unsettled, until `dispatch recover`
settles it, and only the live turn of your close go may close a dispatched
lane; `start-session` takes a closed dispatched lane's state before it reuses
that lane's id, and refuses the id of a lane start whose builder hasn't opened
its lane yet; and `list-sessions` shows a dispatched turn's stage. The role
text changes at the root's next `refresh-workflow --dry-run`, then `--apply`:
`context.md` gains the dispatch's state files, the dispatched builder's turns,
the reviewer the relay starts inside a dispatched run (in who counts as a
reviewer, too), and the project manager's go commands and its check of `Go:`
lines;
`workflows/project-manager.md` gains The dispatch, a dispatched relay's pass in
The review rule, and how to check a dispatched lane's gos; and the `npx`
fallback in `workflows/docs-review.md` moves to 0.20.0. The managed agent
blocks don't change, and lifecycle commands write their project facts as
0.19.0 does.

### Added
- **Dispatch (macOS).** `vibecompass dispatch start --session <lane-id> --prompt
  <file> --sha256 <digest>` starts a lane's builder headless with `claude -p`,
  and `vibecompass dispatch answer --session <lane-id> --text "<words>"` sends
  it the owner's answer (`--close` for a close go). Both are the owner's go
  commands, given with the owner's own `!` line in the project manager's
  conversation, or Claude Code's permission dialog under an ask rule. Each
  checks first (the prompt's digest, Claude Code 2.1.330 or later, the lane,
  any live run or relay, and any relay turn a stopped relay left unsettled)
  and records nothing on a refusal, then records the go
  under `state/dispatch/`, starts the run detached, and prints its id. With
  `--reviewer` and `--reviewer-model`, the review relay follows each turn that
  marks a round, in the same run, up to the cap. `dispatch wait <run-id>` only
  reads: it blocks until the run stops and has let its locks go, within any
  `--timeout`, and prints the stop, from the run history after a closed lane's
  state is gone.
  `dispatch recover` settles a run that stopped without recording its end, and
  never sends a signal: a turn counts as running while any process carrying
  its marker is left, inside its process group or outside it, so a command the
  builder ran in a group of its own keeps the lane reserved, named, until it
  ends; a relayed turn inside it keeps the lane reserved until
  it ends, the relay's state is then settled with the run, and a turn recorded
  before its process is settled by the owner with `--settle <turn-id>` once no
  process carries its id. Until then the lane's conversation stays locked, and
  a relay in a terminal refuses the lane. A close go's run that stopped after
  its turn closed the lane is recovered as closed, with its note, and an
  answer to that lane is refused. `start-session` reusing a closed lane's id
  takes that lane's dispatch state first, so the new lane inherits no builder
  conversation, and refuses the id of a lane start whose builder hasn't opened
  its lane unless it runs in that run's live turn, bound as a close go's is.
  `dispatch ask-rules` prints the ask rules for the owner to add.
- **The builder's turns** pass `--permission-mode <mode> --permission-prompts
  none --output-format stream-json --verbose` (`auto` by default), drop the
  inherited `CLAUDECODE` and `CLAUDE_*` variables, allow the lane's own
  commands, and deny `npm publish`, `gh pr merge`, `gh release`, the relay, and
  the go commands. The first turn starts the conversation with the prompt's
  checked bytes, and each later turn resumes it. Go commands refuse inside any
  dispatched or relayed turn.
- **Close.** `close-session` refuses while a dispatched run is live or left a
  run unsettled; only the live turn of the owner's close go may close the lane,
  checked by its marker, the run's record, and its chain of parent processes.
  The note's `## Review` gains a `Go:` line for each go of a dispatched lane,
  naming its run. A lane never dispatched gets none.
- `list-sessions` shows a dispatched turn's stage.

### Changed
- **The review relay.** Its builder turns allow the lane's own commands
  (`ready-for-review`, `review-check`, `list-sessions`, `lane-env`) in every
  mode, get the lane's port and temp dir, and are told to keep scratch there.
  Its fixed text names the next mark with the CLI the relay runs, not
  `vibecompass` from your PATH. A usage limit stops it by name. Each run's
  stops are kept in `relay.json`, and the go a run records names the Claude
  Code conversation it ran in. It refuses while a dispatched run holds the
  lane or left a run unsettled, `--recover` included. A relay run in a
  terminal keeps its launch and its builder minimum, Claude Code 2.1.318.
- **When a turn has ended.** A relay or dispatched turn counts as running until
  its process group has ended and no process carrying the turn's marker is
  left. Claude Code runs each Bash command in a process group of its own, so
  before this a command could outlive a turn that was recorded as ended. Now,
  once the tool has exited, the relay or the run waits a few seconds for such
  processes, then stops with the lane and conversation reserved and names
  them; recovery and `close-session` wait for them the same way. Nothing sends
  them a signal, and a process that names the marker only where its
  environment can't be told from its arguments is waited out, not called the
  turn's. macOS doesn't show the environment of a system program, such as
  `/bin/zsh` or a command under `/usr/bin`, so a command made only of those
  isn't seen.
- **`ready-for-review`** says what it read: the handoff and review-log lines
  are marked as reads, and a worktree line says whether anything is staged and
  how many tracked and untracked files it read, instead of "staged and working
  changes".
- **Role text.** `context.md` gains the dispatch's state files, the dispatched
  builder's turns, the dispatched relay's reviewer, and the project manager's
  go commands and `Go:` lines; `workflows/project-manager.md` gains The
  dispatch and how to check a dispatched lane's gos.

## 0.19.0 - 2026-11-23

A review relay release: the owner can relay a lane's review rounds between a
read-only reviewer and the builder, a project chooses its review cap at setup,
and `push` sends a root over 4 MB in parts.

Upgrading: `ready-for-review`, `review-relay`, `review-settings`,
`init --review-round-cap`, the lane's `stage:` line, and the push in parts work
as soon as you upgrade. In a project that never runs `ready-for-review` or
`review-relay`, lane inventories change only by the `stage` and `stageReason`
keys, null, in `list-sessions --json`. The role text changes at the root's next
`refresh-workflow --dry-run`, then `--apply`: `context.md` gains the lane's
mark and relay files, the builder's mark and the relay's builder turns, a
relayed reviewer, a relayed pass in the Review log format, the relay's
reviewer in who counts as a reviewer, the project manager's check of relayed
passes, and `review-settings` in the Workflow defaults' cap line;
`workflows/project-manager.md` gains the relay's reviewer in The review rule
and how to check relayed passes; and the `npx` fallback in
`workflows/docs-review.md` moves to 0.19.0. The managed agent blocks don't
change, and lifecycle commands write their project facts as 0.18.3 does. The
relay runs on macOS only. Its reviewer is Codex 0.171.0, the one listed
version; any other version stops before launch, and you review by hand as
before. Its loop needs Claude Code 2.1.318 or later as the builder; with an
older one, run `--one-pass` and answer in the conversation yourself. In the
default builder mode a relayed turn can't ask you, so a command the project's
Claude Code settings don't allow (a test run, say) stops the loop: allow it
there, or run with `--builder-mode auto`. The review cap's default stays 3,
and a cap already in `project.yaml` is kept: a new project chooses one with
`init --review-round-cap <n>` or guided setup's question, an existing one with
`review-settings --round-cap <n>`, and `refresh-workflow` still writes no
`review:` block. `push` needs nothing changed unless `sync.api_url` answers
with a redirect: no push follows one now, small or large, so set it to the
app's final address. A root over 4 MB goes in parts to a hosted app that takes
them. Against a hosted app that predates them, a push of up to 5 MB falls back to one
request, which that app's host may still refuse (Vercel refuses a request over
4.5 MB); above 5 MB, `push` says the hosted app needs an update and sends
nothing more.

### The review relay, the ready-for-review mark, and the review cap at setup

- `vibecompass review-relay --session <lane-id> --reviewer-model <model>`: an
  optional command the owner runs for one builder lane, on macOS. It starts a
  read-only reviewer (Codex; `--reviewer claude` names Claude Code, for which
  no version is listed yet, below) on the owner's own
  sign-in, checks its answer (exactly one verdict for each finding waiting for
  the reviewer), and writes it as the lane's pass in the reviewer's two
  sections. When the lane's mark names the builder's Claude Code conversation
  and the owner has closed it, the relay then sends that conversation a fixed
  `address review` turn and repeats until a clean pass or the cap; otherwise,
  or with `--one-pass`, it runs one pass and stops. Each stop prints the
  reason, the open findings, the choices (each command runs as printed, from
  any folder, with the options the run was started with), and in the loop
  `claude --resume <id>`. Before each builder turn, and again as its prompt
  goes out, the relay reads the mark and the log, and a mark made meanwhile
  withholds the prompt.
  Flags: `--recover`, `--past-cap`, `--one-pass`, `--conversation-closed`,
  `--confirm-each-round`, `--reviewer`, `--reviewer-model`, `--fresh-reviewer`,
  `--builder-mode`, `--reviewer-timeout`, and `--builder-timeout`. It never
  closes, pushes, merges, publishes, releases, or retries, and it reads no
  command, path, mode, or model from a committed file.
- A reviewer runs only on an exact tool version listed as supported for its
  platform, each listed once its read-only checks held on that version; an
  unlisted version stops before launch and names the choices. Listed on macOS:
  Codex 0.171.0. No Claude Code reviewer version is listed: its read-only `git`
  commands can run helpers a repository's own configuration names, which
  nothing confines to reading. The builder needs Claude Code 2.1.318 or later.
- Inside a relayed builder turn, `close-session`, `end-session`,
  `review-relay`, `push`, `promote-hosted`, `demote-hosted`, `connect-hosted`,
  and `sync-adopt` refuse, pushes are rewritten to fail, and `gh` has no
  sign-in.
- A relayed write has two recoverable halves, `wip.md` then `handoff.md`, each
  written only over what it expects to replace; `review-relay --recover`
  finishes an interrupted one as complete, superseded, or discarded, and sends
  no signal to a process it finds from an earlier run. Each turn's processes
  carry the turn's id in their environment: a turn whose process the relay
  couldn't record stays reserved while a process with that id in its
  environment runs or the relay can't look, and, with none found, until the
  owner settles it at `--recover`. One relay runs per
  lane and per conversation. `close-session`
  refuses while a relay runs on the lane or left a write or a turn unfinished.
  The relay's own `git` reads start no fsmonitor, hook, filter, or fetch.
- `vibecompass ready-for-review --session <lane-id> [--path <path>…]`: the
  builder marks a round ready. The mark holds SHA-256 fingerprints of
  `handoff.md` › `## Builder → Reviewer`, `wip.md` › `## Review log`, and the
  work (the lane's worktrees, read file by file with their checked-out
  submodules, and each named path), and the builder's Claude
  Code conversation when it runs inside one. It is refused while a finding
  waits for the builder's response, and it writes the mark under the
  memory-root lock. It works on every platform; in a lane
  reviewed by hand it changes only the lane's stage.
- Lane inventories (`list-sessions`, and the inventories `continue-session`
  and `start-session` print) show a `stage:` line for a lane with a mark or
  relay state: building, ready for review, reviewing, builder answering,
  waiting for the owner with the reason, or review clean. `--json` adds `stage`
  and `stageReason` to every lane, null for a lane with neither.
- The review cap at setup: `init --review-round-cap <n>` and guided setup's
  question write `metadata.workflow.review.round_cap` (1 to 10; Enter keeps the
  default, 3, and writes nothing). `vibecompass review-settings` prints the
  check and the cap in effect, and `--round-cap <n>` writes the cap, keeping
  every other key. `refresh-workflow` still writes no `review:` block.
- The role text: the builder's mark, the relay in the builder workflow, a
  relayed reviewer, a relayed pass in the Review log format, and the project
  manager's check of relayed passes.

### Large hosted pushes

- `push` takes a root over 4 MB. A push of 4 MB or less goes as one request,
  as before. A larger one goes gzip-compressed, in parts of up to 4 MB each:
  `push` starts an upload, sends the parts, and asks the hosted app to commit
  it. The hosted app applies an upload at most once and keeps its answer, so a
  retry after a lost reply gets the original answer. Limits: 25 MB compressed,
  50 MB uncompressed, 4 MB per document, and 5,000 documents. Before this, a
  root over Vercel's 4.5 MB request limit got a bare 413. A push of up to 5 MB
  that holds a document over 4 MB keeps the single request, as before.
- Messages: `Push refused before upload` (nothing was sent), `Push refused`
  (the hosted memory didn't change), and `The push's outcome is unknown` (run
  `vibecompass status`, or push again). `push` never follows a redirect: a
  push of any size answered with one stops with an unknown outcome, since the
  hosted app received it, and says to set `sync.api_url` to the app's final
  address. Before this, a push of 4 MB or less followed it.
- Every push, small or large, is recorded locally only when the hosted app's
  answer names the run and the hosted revision. A cut-off or malformed answer,
  or a connection that drops after the push was sent, leaves the outcome
  unknown and records nothing; an app that can't be reached at all was sent
  nothing.
- A refused push shows the hosted app's recorded details: the reason, the
  path, the hosted head and run when you need to pull first, every schema
  issue it kept, and a count of any it didn't.
- When a push fails after the secret check, `push` and `promote-hosted` print
  the check's report as they do on success, in `warn` mode too.
- After a push succeeds, `push` fetches the notes the hosted app left out of
  its answer (more than 1,000, or one it shortened). If it can't, it says how
  many are missing and names the run that stores them.

## 0.18.3 - 2026-11-16

A lane-lifecycle release: a lane's new branch starts from an up-to-date base,
a long session title no longer stops `close-session`, and lifecycle commands
no longer rewrite the agent files' instructions.

Upgrading: the start point, the note names, and the agent-file behavior apply
as soon as you upgrade, with no setting to change. The managed agent blocks'
instructions now change only at `refresh-workflow --apply` or `sync-agents`.
Before this release, `start-session`, `continue-session`, `switch-session`, and
`close-session` re-rendered the whole block, as 0.18.0's entry says; now they
write only its project facts and say when its instructions differ from the
running package's. To take a release's instructions, run `refresh-workflow
--dry-run`, then `--apply`. An install upgrading from before 0.18.0 keeps
instructions whose decision numbers name decisions in the VibeCompass project's
own log, not yours, until that refresh. `context.md`'s git-binding and
finalized-note lines change at the root's next `refresh-workflow --apply`,
which also moves the `npx` fallback in `workflows/docs-review.md` to this
version. Notes already written keep their names.

- Where a new lane branch starts: `start-session --branch` creates a new
  branch at the checkout's `HEAD`, or at its upstream when `HEAD` is behind
  it. Before it takes the project-memory lock it fetches the checked-out
  branch's upstream into that one remote-tracking ref and nothing else: no
  other configured mapping, no pruning, no tags, no submodules, no automatic
  maintenance, no commit-graph write, and no download from a saved bundle
  URI (your bundle settings stay as they are). A tracking ref that is a
  symbolic ref is never fetched into, since git would write through it to
  another ref; start-session says so and compares with it as it stands. The
  fetch can't prompt: no terminal, Git's prompts and every askpass program
  off, SSH in batch mode unless you set your own SSH command, and Git
  Credential Manager told not to interact. Stored credentials
  still work. It stops after 15 seconds, and start-session goes on as soon
  as git has exited. On Windows, where the package can't stop git's own
  child processes at the limit, it doesn't fetch: it compares with the
  upstream as last fetched and says so (run `git fetch` first to start from
  the remote's latest). Then it compares: behind, the branch
  starts at the upstream and local `main` (or whatever branch is checked out)
  is left alone; ahead or diverged, the branch starts at `HEAD`; each case
  prints what it did and why. Offline, it compares with the upstream as last
  fetched and says the remote couldn't be reached; start-session never fails
  for the network. An existing branch is used as it is, and nothing is
  fetched for it. A lane without `--branch` fetches nothing.
  `base_revisions` records the start point, and the staleness warnings no
  longer count a checkout that is simply behind the lane's base.
- Long session titles: `close-session` used to fail with `ENAMETOOLONG`,
  writing nothing, when a title made the note's file name longer than 255
  bytes (a title of about 240 letters, digits, and hyphens). The note's file name now
  keeps at most 80 characters of the title, cut at a word break, and the
  note's heading keeps the whole title; `close-session` says when it
  shortened the name. Each name stays distinct through its date and session
  number.
- Agent files: `start-session`, `continue-session`, `switch-session`, and
  `close-session` write only an existing managed block's project facts (the
  memory root's path wherever the block names it, the project name in its
  heading, and the Project Snapshot: latest session, latest decision, repos,
  mode) and create an enabled agent file that is missing. A moved root or a
  renamed project still updates at the next lifecycle command. The rest of
  the block changes only at `refresh-workflow --apply` or `sync-agents`.

## 0.18.2 - 2026-11-04

A secret-check release: `push` checks project memory for common key formats
before it uploads it, and by default refuses to upload on a match.

Upgrading: the check runs in `push` (and so in `promote-hosted`) and in
`close-session` as soon as you upgrade, with no setting to change, and by
default a match stops the push before anything is sent. Before your first push
after upgrading, run `vibecompass secret-check` over the root, then remove each
real key (and rotate it) or allow each match that is not a secret with
`--allow`; until then the push stops and lists the matches. Help gains
`secret-check`, its options, and a line under `push`. The text of the managed
agent blocks doesn't change. `context.md`'s Workflow defaults (the secret
check's setting) and its close-out push bullet (what a refusal means, and the
allow command) change only at the root's next `refresh-workflow --apply`,
which also moves the `npx` fallback in `workflows/docs-review.md` to 0.18.2.

- Secret check before push: `push` checks every canonical document it is
  about to upload (`project.yaml`, architecture docs, decisions, and finalized
  session notes) for common key formats: private keys, provider tokens with a
  known prefix, JSON Web Tokens, passwords in URLs, and values assigned to a
  secret-named key. By default a match stops the push before anything is sent
  and prints each match's path, line, and rule, never the matched text. No
  message from the check repeats the setting's value, text from the allow
  file, or an argument it refuses. `project.yaml`
  `metadata.workflow.secret_check` sets `block` (the default), `warn` (report
  and upload), or `off`. `promote-hosted` starts with a push, so it is checked
  and reported the same way, and a refusal stops it before the mode changes.
- `vibecompass secret-check` runs the same check over a whole root on demand
  (`--json` for every match with its column, fingerprint, and whether a record
  allows it) and exits 1 on a match no record allows. `--allow <path>:<line>
  --reason "<why>"` records a match that is not a secret in
  `secret-check-allow.yaml` at the root: the path, the rule, and a hash of the
  match, never the match. A line with two or more matches needs
  `--fingerprint` to pick one.
- `close-session` runs the check over the whole root after it writes the note
  and prints each match no record allows as a warning. It never refuses a
  close.
- The check is best effort: it recognizes formats and can't prove a document
  holds no secret. It reads only what push sends, not lane scratch, the
  READMEs, `context.md`, or Git history.

## 0.18.1 - 2026-11-02

A review-check release: a pass past the round cap no longer needs an owner
line before it.

Upgrading: the review check that `close-session` and `review-check` run, the
note's `Passes:` line, and `review-check --json` work the new way as soon as
you upgrade, in every review mode, with no setting to change. Help, command
options, and the text of the managed agent blocks don't change. `context.md`'s
Builder workflow, Review log format, review check paragraph, and Workflow
defaults, and `workflows/project-manager.md` › The review rule, change only at
the root's next `refresh-workflow --apply`. Until then they still ask for an
owner `another round` line before a pass past the cap, which the check accepts
and no longer needs. That refresh also moves the `npx` fallback in
`workflows/docs-review.md` to 0.18.1.

- Review check: a pass past the round cap no longer needs an owner
  `another round` line before it. A pass counts only when a reviewer the owner
  started runs it, so starting that reviewer is already the owner's choice of
  another round. The check drops that failure in every mode, and no setting
  changes: `round_cap` keeps its meaning and range. The cap stays the builder's
  stop-and-report point: once a lane has run `round_cap` passes, the next step
  for a finding waiting for the reviewer is to stop, list the open findings, and
  say that the next pass runs past the cap, and the owner starts a reviewer,
  defers the finding, or leaves the lane open. Owner lines stay for `defer` and
  `leave open`; `another round` is still accepted and listed in the note, so
  older logs still pass, but nothing requires it and the check counts it for
  nothing. The note's `Passes:` line, and `review-check`'s, now says how many
  passes ran past the cap (`4 against a cap of 3, 1 past it; reviewers: …`)
  instead of counting the owner's `another round` lines, and
  `review-check --json` adds `passes_past_cap` beside `another_rounds`. A
  failure's `kind` is no longer `cap`.

## 0.18.0 - 2026-10-31

A session-protocol release: a project manager role, a review record that
`close-session` checks, links from lanes to plan tasks, and installed text,
command output, and help that name none of the package's own decisions by
number.

Upgrading: help, command output, the new flags, `review-check`, and the review
check at close work as soon as you upgrade. The managed agent blocks change the
next time a command renders them: `start-session`, `continue-session`,
`switch-session`, `close-session`, `sync-agents`, or `refresh-workflow --apply`.
`context.md` and the generated guides change only at the root's next
`refresh-workflow --apply`, which also creates `workflows/project-manager.md`.
Until then they keep their old text: they don't describe the project manager
role, the Review log format, or plan task links, and their decision numbers
name decisions in the VibeCompass project's own log, not in yours. The review
check runs in `warn` mode unless `project.yaml` says otherwise, so upgrading
blocks no close, but a lane whose `## Review log` has no pass line in the
record format closes with a failed check line in its note.

- Project manager role: a third session role beside builder
  and reviewer, entered with the prompt command
  `join as project manager <plan-path>`. The trigger opens and selects no lane;
  the agent reads `context.md`'s session startup steps 1–3, then the new
  generated `workflows/project-manager.md`, then the plan, and with no plan
  named asks which one to run or offers to write one. The workflow file holds
  the generic role: inputs and outputs, the seven-part build prompt, the review
  rule, checking close reports, when to move on, the plan format (task lines
  `- [ ] <ID> — <scope>`, `<plan-path>#<ID>` outside the plan, the session map,
  the owner actions), starting on a project with no plan (a reviewed lane that
  writes one; tasks named in words or as "proposed" IDs until then, which the
  plan keeps), operating rules, and publication by mode. `init` writes
  it; `refresh-workflow` creates it on an existing root, updates a generated
  copy, and leaves a file it did not generate alone.
- `start-session --role builder|project-manager` records the lane's role in
  `session.yaml` (`role: "builder"` by default). An unknown value fails before
  anything is written. A lane without the field, such as every lane opened
  before this release, is a builder lane, and no command changes a lane's
  role. `list-sessions` names a project-manager lane's role, `--json` gives
  every lane a `role`, and `continue-session` prints the role it resumed
  (`role` in `--json`) and refuses `--role`.
- `context.md`: the Session roles table gains the project manager row, and its
  `continue session` row names the lane's recorded role; a Project manager
  workflow section; the Open, resume, or choose rules count only builder lanes
  for `start session`'s automatic resume, so one builder lane beside one
  project-manager lane is resumed by id and a root with only project-manager
  lanes gets a new builder lane; the builder workflow re-reads finalized notes
  and other open lanes' scratch before any release, merge, publish, or push
  step and before asking the owner to decide; and the reviewer workflow,
  handback text, and `reviewer handback` default name the only two sections a
  pass writes, `wip.md` › `## Review log` and `handoff.md` ›
  `## Reviewer → Builder`.
- Managed agent blocks: the `join as project manager` prompt command, the
  `start session`, `continue session`, `review handoff`, and `close session`
  summaries updated for roles, and two Hard Rules lines, the builder's re-read
  and the reviewer's write boundary. An existing root gets them the next time a
  command renders its blocks (Upgrading, above).
- Review record and check: a lane's `wip.md` › `## Review log` holds
  line records, `- pass <n> | <time> | <reviewer> | <scope> | <outcome>`,
  `- response <n> | <time> | <builder>`, and
  `- owner | <time> | <owner> | <choice> | <reason>`, with finding lines
  `  - <id> | <severity> | <status> | <reason>` under passes and responses and
  continuation lines under findings. `close-session` parses the record after it
  reads `wip.md` and before it writes anything, and checks it: a pass line, no
  malformed line (the message names the first one), no open finding the owner
  hasn't deferred, and no pass past the cap without the owner's
  `another round` lines. It covers every builder lane, and a project-manager
  lane once its log has a pass line. A `## Review log` heading inside a code
  fence elsewhere in `wip.md`, such as an example in `## Log`, is not the log.
- `project.yaml` › `metadata.workflow.review` takes `check` (`warn`, the
  default, closes and records the failures; `block` refuses to close, writing
  and deleting nothing; `off` skips the check) and `round_cap` (1 to 10,
  default 3). An unknown key or value warns at close and falls back to that
  key's default. `init` and `refresh-workflow` write no `review:` block, so
  every install gets `warn` and upgrading blocks no close.
- `close-session --review-override "<reason>"` closes despite a failed check,
  block mode included, on the owner's instruction and in the owner's words;
  `--review-note "<text>"` (repeatable) adds lines to the note's review section.
  `close-session` prints the check line.
- Finalized notes gain a `## Review` section after `## Models used`: a `Check:`
  line (`passed`, `failed (warn): …`, `overridden by the owner: …; failures: …`,
  `off`, or `not required (project-manager lane)`), a `Passes:` line with the
  count against the cap and the reviewers, one line per finding with the
  builder's last disposition and the reviewer's last verdict, each owner line,
  and the `--review-note` lines; a malformed record gets
  `No parseable review record: <the first bad line>` instead. Each deferred
  finding joins the note's next steps with the builder's or the owner's reason,
  unless a `--next-step` names its id.
- `vibecompass review-check [--session <lane-id>] [--json]` runs the same parse
  and check on an open lane without closing it or writing anything: each
  finding's state, the passes against the cap, the owner lines, and the
  result; it exits 0 when the check passes and 1 when it fails.
- Independent review: a pass counts only when a reviewer the owner
  started runs it, pointed at the lane with `review handoff <lane-id>`. An
  agent the builder launched or directed (a subagent, a second model, a review
  tool run on its own work) does the builder's own checks, recorded in
  `## Log`, never as pass lines. The check can't verify who started a run, so
  the rule is in the text each role reads: `context.md` gains a Review log
  format section (the grammar, a worked example, who counts as a
  reviewer, and the check), and its builder, reviewer, and project manager
  workflows carry the rule; the builder runs `review-check` before
  `close-session`, and the close-out text no longer says the note drops the
  review log. `workflows/project-manager.md`'s review rule, close-report check,
  and reviewed-lane rule compare each pass's reviewer with the one the build
  prompt or the owner named. The managed blocks gain a Hard Rules line, and the
  `review handoff` and `address review` summaries name the record lines.
  `context.md`'s Workflow defaults name both review keys and their effective
  values. An existing root gets the managed blocks' lines the next time a
  command renders them, and the rest at its next `refresh-workflow --apply`.
- Plan task links: `start-session --plan-task "<plan-path>#<ID>"`,
  repeatable, links a lane to the plan tasks it works on. Before anything is
  written, each reference is checked: the plan is a root-relative `.md` file
  under `architecture/`, and the ID has the task-ID shape (`[A-Z]{1,6}[0-9]{1,3}`)
  and names a task line in that file's `## Next steps` (a top-level
  `- [ ] <ID> — <scope>` or `- [x] <ID> — <scope>` item; bold labels, nested
  subtasks, and fenced lines are not tasks). A failure names the problem, and
  an unknown ID lists the plan's task IDs. A ticked task warns and the link is
  kept; a repeated reference is stored once. Links are stored as `plan_tasks`
  in `session.yaml`, a list of quoted refs, and the plan's path joins the
  lane's `architecture_docs` when it is missing, so the brief and the overlap
  warnings see it. Quote the reference: `#` is a glob character in zsh.
- `continue-session --plan-task` adds links, validated the same way, and
  nothing removes one. It updates `plan_tasks` and `architecture_docs` in
  place and leaves every other field as it is. A lane without `plan_tasks`,
  such as every lane opened before this release, has no links.
- `list-sessions`, and the inventory `continue-session` prints when it won't
  guess, show `    tasks: <ref>[, <ref>…]` under a linked lane; `--json` gives
  every lane `planTasks`, a list of `{ plan, id }`, empty when there are none.
  `start-session` and `continue-session` print the lane's links.
- `close-session` writes a `## Plan tasks` section after `## What we worked on`,
  one bullet per link, and prints a reminder to tick each linked task once it
  is merged and verified, or to annotate it. It ticks nothing. Notes from
  unlinked lanes are unchanged.
- `context.md` and `workflows/project-manager.md`: a build prompt's
  `start-session` line carries one quoted `--plan-task` per task, the builder's
  start line names the flag, and the project manager compares the note's
  `## Plan tasks` with the prompt and the session map. An existing root gets
  this text at its next `refresh-workflow --apply`.
- The help's decision-log options list `append-decision --session`, which the
  command already accepted.
- Decision numbers: the text the package installs or prints names none of the
  package's own decisions by number. Those numbers belong to the VibeCompass
  project's private decision log, so in any other project they pointed at that
  project's own decisions. `context.md`, the generated guides
  (`workflows/project-manager.md`, `workflows/docs-review.md`, and the
  `architecture/`, `decisions/`, and `sessions/` READMEs), the managed agent
  blocks, command output (including the `brief.md` header, the Current session
  block's next step, and `state/promoted-root.json`'s note), help, and the
  README state each rule where its number was, and section headings drop
  theirs, such as `context.md` › Review log format and
  `workflows/project-manager.md` › Plan format. Numbers read from your own log
  stay: the managed block's latest decision, decision index messages, the
  brief's units and excerpts, and lineage output; so do the example decision
  headings in the decisions README and `decisions/EXAMPLE.md`, which show your
  own numbering. Nothing else changes: no flag, file format, exit code, or check. Help,
  command output, and the managed block change on upgrade (the block at the
  next lifecycle command); `context.md` and the generated guides change at the
  root's next `refresh-workflow --apply`; a `brief.md`, Current session block,
  or `state/promoted-root.json` a command wrote earlier changes when it is next
  written. A test fails when a decision number appears in rendered installed
  text, help, a string literal in the shipped source, the README, or a
  CHANGELOG entry from 0.18.0 on, outside the example decision headings.

## 0.17.5 - 2026-10-18

A small API release for the MCP server's opt-in `get_brief` (D-386). The brief
engine and every command behave as before, and the lane brief stays opt-in
(D-368).

- `readBriefSettingsForRoot(rootDir)` is now exported. It reads a root's
  `project.yaml` `brief:` settings with the parser the brief and lifecycle
  generation already use, and returns
  `{ enabled, enabledDeclared, exclude, problems, repos }`. `vibecompass-mcp`
  0.1.8 reads it to offer `get_brief` only on a root that sets
  `brief.enabled: true`, so the server and the lifecycle never parse the
  setting two ways.

## 0.17.4 - 2026-10-17

A small sync fix: `pull-preview` and `sync-adopt` work on a root that has never
synced. The lane brief stays opt-in (D-368).

- `pull-preview` and `sync-adopt` no longer fail on a newly connected root.
  With no sync cursor yet, they sent an empty base revision, which the hosted
  server rejects as invalid (a 422) instead of returning a preview. They now
  leave the base revision out until there is one, as `push` does.
- Tests: the suite passes under any temp directory. One A7 evaluation-harness
  test passed only under a long temp path, such as a `lane-env` shell's. The
  harness's isolation index also names its own-location rule in its method
  text; its fingerprints are unchanged. The harness is not part of the
  published package.

## 0.17.3 - 2026-10-12

A small sync release: `push` tells you what the hosted dashboard could not
show. The lane brief stays opt-in (D-368).

- `push` prints the server's projection warnings. The server builds the
  dashboard in the same step as the push and reports anything it could not
  build, such as a file whose decision links could not be read
  (`lineage_extraction_failed`, D-371). `push` now prints each one as a
  `Note: <code> (<path>): <message>` line after the run, so you learn about it
  in the terminal instead of only from a dashboard notice. The push itself
  still succeeded. A push with nothing to report prints no extra lines.

## 0.17.2 - 2026-10-12

Lockstep release with the app's lineage port: section headings open a fence
only where masking does, commands leave nothing behind on an uninitialized root,
agent files show a repo's remote beside its local path, `init` ignores lane
scratch, and the scanner's section warnings read headings fence-aware. The
lane brief stays opt-in (D-368).

- Lineage: section headings in architecture docs and session notes now open a
  fence only where masking does. A backtick fence's info string holds no
  backtick, so a prose line that starts with backticks, such as
  ```` ```a`b ````, no longer hides every later heading of the file. Before,
  the decisions listed under a later `## Decisions made` heading were missed as
  `made` relations, and later citations were filed under the wrong section.
  Tilde fences may still hold backticks in their info string. A shared golden
  fixture pair (`note-fence-opener`, `doc-fence-opener`) pins the rule for the
  app port.
- Commands no longer leave directories behind on an uninitialized root. A
  write command run against a missing root (or a folder holding no project
  memory) left an empty `state/` directory, and the root folder itself, behind
  before it failed. The cross-process lock still serializes every command
  there, since `bootstrap` and `apply-export` from an external bundle can
  create a root, but at release it removes the directories it made while they
  are still empty. Session commands report the missing root instead of a
  missing `project.yaml`.
- Agent files and `context.md` show a Git repo's remote when `project.yaml` also
  records its local `path:`, as `<remote> (local path <path>)`. Before, any repo
  with a path read as a local folder. Local-folder sources and repos without a
  path read as before; run `vibecompass sync-agents` to refresh managed blocks.
- `init` adds `sessions/active/` to the root's `.gitignore` beside `state/`, so
  a versioned memory root never commits local-only lane scratch (D-278). It
  appends only the entries a `.gitignore` lacks. An existing root's
  `.gitignore` is not changed; add the line yourself.
- Scanner: the recommended-section warnings for architecture docs and session
  notes ignore headings inside fenced code, with the read model's fence-aware
  reader. A fenced example `## Description` no longer hides a missing real
  section.

## 0.17.1 - 2026-10-07

Hardening release: decision lineage fails soft, the read model reads sections
fence-aware, and close-session no longer leaves half-deleted worktrees. The lane
brief stays opt-in (D-368).

- Lineage fails soft (D-371): when the lineage parser throws on a file, the read
  model still loads and `decision_lineage.status` is `unavailable`, listing the
  file in `unavailable_sources` with a `lineage-extraction-failed` diagnostic
  (the error's class and first line, at most 200 characters). Relations, counts,
  and `getDecisionLineage`'s lists are null, never empty. `getProjectContext`
  gains a `decision_lineage` status, so Local MCP's project context shows it.
  Before, one parser exception failed the whole read model: the brief, every
  Local MCP read, and agent-file sync. Available lineage is unchanged, with the
  same relation records and contract version 1.
- Brief: with lineage unavailable, the brief abstains. It is `incomplete`, shows
  the lane only, and lists the file lineage could not be read from, the
  overview, and `decisions/INDEX.md` as required reads. A lane `brief.md`
  written then records a failed generation, so `continue-session` regenerates
  it.
- Read model (D-372): architecture component sections (Description, Details,
  Next steps, Retrieval guidance, Review metadata, Involved files) are read
  fence-aware, and the first section of a title wins. A heading inside a fenced
  example no longer replaces the real section (for example a sample
  `## Description` in a schema doc). It is the brief's reader, now shared.
- Lineage: section headings in architecture docs and session notes now follow
  the closing-fence rule that 0.17.0 gave masking. A fence closes only on a
  line of its opener's own character, so a mixed line such as ```` ```~~~ ````
  no longer ends an example early. In 0.17.0 a sample `## Decisions made`
  heading after such a line could be taken as the note's listing, making a
  false `made` relation and missing the real ones, and later real headings
  could be read as fenced. A shared golden fixture pair
  (`decisions-fence-closing`, `note-fence-closing`) pins the rule for the app
  port.
- close-session: git removes a lane's worktrees with no time limit. A removal
  killed by the 120-second limit while deleting a full `node_modules` left a
  half-deleted checkout that the next close counted as modified. Git still
  refuses locked worktrees, worktrees with submodules, and modified ones before
  it deletes anything.
- Tests: the lane-runtime settings test passes inside a `lane-env` shell.

Not listed in 0.17.0's notes, though it shipped there: masking and decision
entry structure closed a fence only on a line of its opener's own character,
so a sample `**Supersedes:**` line after a mixed ```` ```~~~ ```` line no longer
declared false lineage.

## 0.17.0 - 2026-10-03

Session brief retrieval and framing fixes (recall plan A7). The lane brief stays
opt-in (D-368). The re-evaluation meant to decide default-on stopped at a protocol
deviation before any run was graded, so it gives no evidence either way. These
fixes target misses from the earlier evaluation and were checked on its tuning
tasks with briefs alone, not in an agent evaluation.

**Breaking for `vibecompass brief --json` consumers:** contract version 2 removes
`selection.narrowed` (see below). Other commands and the read model are unchanged.

- Selection: a decision is also matched on the sentences in architecture docs
  that cite it (the overview included; Review metadata and Involved files
  excluded), so a doc's own words reach a decision whose entry uses different
  ones. A doc shares the keyword relevance of the decisions it cites, so a doc
  whose Description misses the task's words is still reached through the
  decisions it describes. Common abbreviations meet their long forms
  (organization/org, repository/repo, configuration/config, database/db,
  environment/env, documentation/doc, authentication/auth).
- No-match: evaluative words ("clearer", "flaky", "noticeably") and
  kind-of-work words ("investigate", "failure", "bug") never count as a task's
  distinctive topic words. When the distinctive topic words are mostly unknown
  to memory and only keywords matched, the status is `no-match` with up to four
  nearby reads (paths that share other task words, never presented as
  relevant). This replaces the narrow `partial` match.
- Framing: a brief with units says it is a starting point of cut excerpts that
  can miss the doc a task depends on, and names up to six of the task's words
  to search for beyond it (`selection.search_terms` in `--json`).
- Lane `brief.md` format 2: `exclude` and `repo_aliases` show at most four
  entries, bound by `exclude_digest` and `repo_aliases_digest`, so staleness
  checks stay complete as settings and repos grow; a header comment says the
  token budget covers the body only. Format 1 briefs read as stale and are
  regenerated on resume.
- `--json` contract version 2: `selection.narrowed` is replaced by
  `selection.topic_absent` and `selection.search_terms`; follow-ups gain the
  `nearby` priority.

## 0.16.0 - 2026-09-30

The session brief ships as an opt-in experiment (D-368). In a baseline-versus-brief
evaluation that did not fully follow its own protocol, the brief arm met the numerical
recall targets and made none of the labeled forbidden authority claims, but lost nine
facts that agents without a brief found. That does not support turning it on by
default, so `start-session` and `continue-session` write a lane brief only when
`project.yaml` sets `brief.enabled: true`. `vibecompass brief` works on request
either way.

- Read model: architecture components now carry `retrieval_guidance` (the
  `## Retrieval guidance` section) and `retrieval_scope` (the "Retrieval
  scope" bullet under `## Review metadata`); both are `null` when absent.
  Existing fields are unchanged.
- Add typed decision references and declared decision lineage
  (`decision_lineage` on the read model, contract version 1). Architecture
  docs `cites` decisions, session notes `references` them and `made` the ones
  listed at the start of a top-level "Decisions made" bullet, and decision
  entries declare `supersedes` / `amends` / `preserves` only from their own
  wording, with extent (`full` / `partial` / `scoped` / `unqualified`) and
  scope. Other lineage-like wording is `unknown`; mentions are `references`;
  nothing is inferred as "governs" or "currently valid" (D-359). Every
  relation carries source path, section, line, document and section hashes,
  and explicit-or-inferred evidence (range interiors are inferred).
- Lineage stays conservative: fenced examples, another decision's restated,
  reported, or uncertain claim ("D-020 supersedes D-010", "As D-020
  supersedes …", "Documents how D-020 supersedes …"), contrast objects
  ("separate from D-169"), hypothetical wording (may, would, if, unless, …),
  and negated preservation ("cannot preserve") never certify a relation;
  prohibited change ("cannot supersede", "cannot be superseded by <this
  entry>") is preservation, and a requirement ("must retain") still
  certifies preservation. An
  `unknown` is kept beside certified relations unless one shares its object
  (coordinated verbs). Historical retention ("kept for historical reference")
  never overrides partial or scoped wording. Decision IDs must be positive
  safe integers, so malformed ranges cannot loop.
- Recognize the optional structured lineage fields `**Supersedes:**`,
  `**Partially supersedes:**`, `**Amends:**`, and `**Preserves:**` on new
  decision entries (D-363); they win over prose for the targets they name, and
  malformed items become diagnostics.
- Add `getDecisionLineage(readModel, id)` (declared successors transitively,
  incoming and outgoing lineage, citations, and the notes that made it) and
  export the pure extractors (`extractDecisionFileRelations`,
  `extractSessionNoteRelations`, `extractArchitectureDocCitations`,
  `scanDecisionReferences`, `buildDecisionLineageModel`) with shared fixtures
  in `src/tests/fixtures/decision-lineage/` for the app port.
- Add `vibecompass brief` and the read-only session brief engine
  (`buildSessionBrief`, `renderBrief`; plan task A3, D-359). Given a task, and
  optionally files, feature slugs, claims, a lane, and a budget, it selects the
  memory a session should read first — through the file-owner index (repo
  aliases and workspace paths such as `vibecompass-app/src/…` both match),
  lane-declared docs, feature slugs, and deterministic keyword matching on
  titles, Description, and Retrieval guidance (no embeddings, no network, no
  model) — and packs whole units (lane, decision-lineage, doc, note,
  watch-out) into an estimated token budget (Unicode code points ÷ 4 over the
  whole rendered brief; default 6,000, minimum 800). Every brief states
  `complete`, `partial`, `incomplete` (with prioritized required reads, also
  used for retrieval errors), or `no-match`, lists at most 12 follow-up reads
  plus "+N more" (the full list is in `--json`), and never emits a decision
  without every declared superseding or amending successor. Uncertified
  lineage wording becomes a follow-up read, never a status. The command
  writes nothing: no manifest refresh, state write, lane write, or agent-file
  sync, so it is safe against a hand-maintained root.
- Session brief in the lane lifecycle (plan task A4, D-359, D-364, D-368),
  opt-in: when `project.yaml` sets `brief.enabled: true`, `start-session` and
  `continue-session` write `sessions/active/<lane-id>/brief.md` from the lane's working-on,
  claims, and feature slugs, after every lifecycle write succeeded and inside
  the same lock. `continue-session` keeps a current brief and regenerates a
  missing or stale one, and lists it under "Read next". A brief failure is a
  warning plus, when the file can be written, an `incomplete` brief naming the
  reason; it never fails the command, and existing lifecycle refusals fail as
  before. Without the setting (or with `brief.enabled: false`), lifecycle
  commands print `Brief: off (…)`, write no brief, and leave a brief already
  in the lane untouched; `--no-brief` (start and continue) skips generation
  for one command on a root that opted in. Every other lifecycle effect is
  unchanged. `vibecompass brief --write` writes or regenerates the lane brief
  on request whatever the setting; `vibecompass brief --check [--json]`
  reports whether it is stale, without writing.
- `brief.md` opens with a YAML header that binds its inputs: source root and
  lane with the lane's session date and number, destination root and lane, a
  digest of the canonical corpus it read, short hashes of the docs, decision
  entries, and notes it drew text from, the lane scratch it read (`handoff.md`
  bytes, the `session.yaml` fields it uses, the other active lanes), and the
  repo alias map, plus ready-to-run check and refresh commands that keep the
  root, lane, and source explicit. The body is exactly what
  `vibecompass brief` prints for the lane. Staleness is computed from the
  bindings, not stored: any hash, the session identity, or the alias map
  differs, or the check cannot read what it needs; resume bookkeeping
  (`resumed_at`, `resume_count`) never makes a brief stale. Memory that
  cannot be read (invalid settings included) is a failed generation
  (`generation: "failed"`; `brief --write` exits 1), while mandatory units
  overflowing the budget is a successful `incomplete` brief.
- `project.yaml` gains an optional `brief:` mapping (D-364): `enabled`
  (default `false`; `true` opts the root into lifecycle generation, D-368),
  and `exclude`, a list of root-relative globs (`*`, `**`, `?`; case-insensitive)
  naming canonical documents every brief must never read. Excluded files are
  dropped from the scan before they are opened, so they contribute nothing to
  selection, ranking, citation propagation, bindings, or output. Malformed or
  unknown `brief` settings, or an unreadable `project.yaml`, fail closed: the
  brief reads no canonical document and is `incomplete`; scans warn with
  `project-brief-invalid`. `loadProjectReadModel` and other consumers are
  unaffected.
- Dual-root source for dogfood roots (D-255, D-364): `continue-session`,
  `brief --write`, and `brief --check` accept `--source-root <root>` (and
  `--source-session <lane-id>`, which must equal the lane) to build the brief
  from another memory root's matching lane — same id, session date, and
  session number, or the brief is refused (`incomplete`, with the reason).
  The source root is only read (no lock, manifest, lane, stamp, or agent-file
  write) and is byte-identical afterwards; both roots' exclusions apply;
  destination repo ids translate to the source's by matching remotes. The
  option is never inferred: a brief built from another root is stale for a
  run that does not name it, and that root is not read.
- Generated `context.md`, the managed agent block, and the scratch listings
  now tell agents to read the lane's `brief.md`, when present, before planning,
  and describe lifecycle generation as opt-in. The lane
  `wip.md` template gains an optional `## Context used` section for the docs
  and decisions the lane actually relied on.

## 0.15.0 - 2026-09-25

- Add a layered local credential store for hosted sync tokens (D-355). Every
  hosted command now resolves the token in a fixed order: the binding's env
  var when set (per-shell override for CI, automation, and agents), then the
  per-user credential store keyed by hosted URL + project id. The store lives
  outside every project root (`VIBECOMPASS_CONFIG_DIR`, else
  `$XDG_CONFIG_HOME/vibecompass`, else `~/.config/vibecompass`;
  `%APPDATA%\vibecompass` on Windows); its `credentials.json` index is
  written `0600` inside a `0700` directory and a world-readable file is
  refused. Secrets go to the OS keychain when one is available (macOS
  Keychain via `security`, Linux `secret-tool`) and otherwise into the file;
  the index records which backend holds each entry. `project.yaml` is
  unchanged (`credential_source: env` + `credential_env_var` stay required),
  so older CLIs keep working against the env var.
- `connect-hosted` captures the token after writing the binding: a hidden
  prompt on a TTY, `--token-stdin` for scripts and agents, `--no-store` to
  keep the env-only path, and `--credential-store <auto|keychain|file>`.
  When the env var is already set it says so and points at
  `sync-credential set --from-env` instead of storing silently.
- Add `vibecompass login [--sync-target <name>] [--api-url <url>]
  [--project-id <id>] [--label <text>] [--no-browser] [--poll-timeout <s>]`:
  a browser device-code sign-in. The CLI prints and opens the dashboard
  approval link with a short code, polls until the project owner approves,
  stores the minted token, and writes the sync binding when the root is not
  bound yet (promoting `local-only` to `local-primary` like `connect-hosted`).
  An unknown `--sync-target` is created only with an explicit `--api-url`;
  a mismatched `--api-url` on a bound root fails closed.
- Add `vibecompass sync-credential <set|remove|list>`: store a dashboard
  token (hidden prompt, `--token-stdin`, or `--from-env`), forget one, or
  list stored entries (metadata only, never values; `--json`). `--api-url`
  + `--project-id` address a hosted project without a bound root.
- `status` prints `Hosted sync:` and `Sync credential:` lines (source only:
  env var, OS keychain, credential store file, or missing) and recommends
  `vibecompass login` when nothing holds a token. Missing-credential errors
  from push, pull, mode transitions, and hosted docs-review now name
  `login` first, then `sync-credential set`, then the env var override.
- Init and connect-hosted no longer tell users to export the token in
  every terminal or persist it in a shell profile.
- Credential store hardening (review passes 1–3): every store mutation
  takes a cross-process lock file next to the index that appears atomically
  (owner record hard-linked into place) and names its owner (id, pid, host).
  The lock is never taken from a live process on this host, however long it
  waits on a keychain prompt; writers wait up to 10s, then fail naming the
  owner. A lock whose owner process no longer exists is recovered through a
  second reclaim lock so exactly one reclaimer removes it after re-reading
  the owner; locks from another host, unreadable locks, and a reclaim lock
  left by a crashed reclaimer are never removed automatically (the error
  names them). The index is written through an exclusively created random
  temp file plus atomic rename while the lock is held, so parallel logins,
  `sync-credential set`, and `remove` never drop each other's entries;
  target identity lowercases only scheme and host (paths keep their case);
  keychain labels are sanitized and keys outside the keychain-safe charset
  map to a digest account, so any project name can be stored; under the
  default `auto` policy a failed keychain write (headless session, locked
  keychain, missing Secret Service) falls back to the file store with a
  printed warning instead of losing a one-time claim. `login` bounds every
  network wait (start, polls, body reads) by `--poll-timeout`.
- `login` is the one recommended connection path (D-356): help lists it
  right after `init`, `init` and missing-token errors point only at it, and
  `connect-hosted` on a terminal starts the browser sign-in when you press
  Enter at its token prompt. Dashboard tokens, `--token-stdin`,
  `sync-credential`, and the env-var override remain for CI, scripts, and
  browserless machines and are labelled advanced.

## 0.14.0 - 2026-09-23

- Add `continue-session [<lane-id>]` (D-353): resume an already-open lane
  through the D-277 resolver (explicit id → worktree marker → single lane).
  The lane keeps its opening date and session number; the command records
  `resumed_at` / `resume_count` in `session.yaml`, appends a dated `Resumed`
  line to `wip.md ## Log`, moves the index `current` hint and the Current
  session block to the lane (showing the resume date), optionally refreshes
  `--working-on`, prints the wip/handoff/latest-note paths plus runtime and
  git-binding reminders, re-emits the docs-update staleness set as
  `Resume staleness` warnings, and supports `--json`. With two or more active
  lanes and no selection, or with an unknown explicit id, it fails closed and
  prints the lane inventory. All inputs are read and outputs prepared before
  the first write, so a refusal (missing CLAUDE.md, unparseable scratch or
  metadata) changes no bytes; `--working-on` text is written literally,
  hand-spaced or CRLF metadata keys are replaced rather than duplicated, and
  Current-session fields carry over only for the exact same lane id.
- `list-sessions` renders the shared lane inventory (opened date/session
  number, resume count, branch/worktrees, port, last log line, current hint)
  and accepts `--json`; the header now says `current hint`.
- `start-session --id <existing-lane>` fails closed before any preflight and
  names `continue-session`; starting a lane while others are active warns with
  the resume alternative.
- Generated `context.md` gains an "Open, resume, or choose" protocol and a
  `continue session` prompt command; the managed agent block gains the
  matching hard rule (resume instead of re-start; with 2+ lanes inventory and
  ask, never adopt the current hint silently).
- Report byte-identical managed agent instruction files as `unchanged` from
  `sync-agents`, `refresh-workflow`, and session lifecycle syncs instead of
  reporting a no-op as `update` / `dry-run-update`; missing or incomplete
  managed markers remain warning-only and are never overwritten.

## 0.13.1 - 2026-09-11

- Add strict backward compatibility for intentional legacy recovery checkpoints
  at root `sessions/YYYY-MM-DD.md` paths with an exact
  `# Recovery checkpoint — YYYY-MM-DD — <title>` H1; project them with their
  matching `session_date`, title, and
  `session_number: null` without inventing numbered-session chronology.
- Preserve fail-closed behavior for malformed, mismatched, untitled, or nested
  recovery checkpoints and all existing numbered-session behavior, with focused
  parser, manifest, read-model, and session-lifecycle regression coverage.

## 0.13.0 - 2026-07-11

- Architecture docs are now explicitly current-state contracts (D-292/D-293):
  generated context/README/workflow guidance, the docs-update recommendations,
  close-session guidance, and the docs-review prompt all state that updates
  fold into existing sections in place — work/ship chronology goes to session
  notes, decisions record accepted choices, and the doc keeps the durable
  plan, unresolved next steps, and rollout state.
- New advisory changelog-shape detection: the shared scanner emits one
  aggregated `architecture-changelog-smell` warning per doc (conjunctive
  line-local signals; fenced/inline code, comments, and blockquotes masked),
  and `docs-review --apply-output` emits the matching
  `changelog_shaped_architecture_doc` warning. Optional frontmatter
  `content_mode: chronological-ledger` suppresses only this advisory;
  explicit unknown/non-string values warn. Advisory-only — never gates
  close-session or read-model projection.
- `docs-update` affected docs now carry a self-describing
  `size: { byteLength, softLimitBytes, exceedsSoftLimit }` advisory (the
  12000-byte soft budget is hoisted from docs-review into the shared
  scanner); a session-scoped size advisory renders in the plan instead of a
  standing status warning.
- Local docs-review prompt is v8; local parser is `docs-review-parser-v2`
  (new warning codes). `detectChangelogShapedLines` and
  `ARCHITECTURE_DOC_SOFT_SIZE_LIMIT_BYTES` are exported as public API for
  hosted-parser parity consumers.

## 0.12.0 - 2026-07-10

- New `vibecompass bootstrap --bundle <file>` materializes a complete local
  root from a hosted bootstrap-export bundle (fail-closed hash validation,
  verbatim writes, sync-cursor seeding for local-primary bundles).
- New `vibecompass sync-adopt [--accept-divergence]` re-baselines a root's
  sync cursor onto the hosted head after a divergence preview (D-215) — the
  recovery path for fresh clones and second devices.
- New `vibecompass promote-hosted [--resume|--abort]` and
  `vibecompass demote-hosted [--accept-divergence]` run the D-288 two-phase
  hosting-mode cutover: fresh verified baseline, server-side transition
  intent with a completeness report, local flip + promoted-root marker, and
  confirm — resumable after any crash and fully reversible.
- Promoted roots hard-refuse canonical write commands (override with
  VIBECOMPASS_ALLOW_PROMOTED_ROOT_WRITES=1); `vibecompass status` now checks
  the hosted mode and warns on local/hosted mode mismatches.
- `apply-export` pre-validates every operation before writing and treats
  already-applied operations as converged, so retries after partial failure
  succeed. `docs-review --apply-decision-artifact` is idempotent and
  crash-safe (provenance Source line, marker repair, post-write verification,
  code-enforced append-only) and warns on hosted-only roots.

- The missing-sync-token error now explains how to recover: re-export the bound
  env var, persist it in a shell profile, or rotate the token from the hosted
  dashboard (previously a bare "requires VIBECOMPASS_SYNC_TOKEN" with no
  guidance). README documents the persistence recipe.
- AGENTS.md gains a release checklist, including verifying that
  `vibecompass-mcp`'s dependency range still spans the new version so core
  releases stop stranding the MCP package (its `^0.1.0` pin had drifted 27
  releases behind).

## 0.11.2 - 2026-07-06

- Complete the remaining Phase 8 start-session overlap warnings: lanes can now
  declare expected architecture doc paths with `--architecture-doc` and
  decision domain files with `--decision-domain-file` / `--decision-domain`;
  active-lane overlap warnings compare normalized path spellings for those
  fields, and same-repo ownership ambiguity now covers one-sided or
  unparseable path claims while treating single-repo unprefixed claims and
  disjoint feature slugs as real non-overlapping ownership.
- Harden S2 lane-marker follow-ups: mutating session commands revalidate a
  pre-lock marker snapshot after acquiring the memory-root lock, close-session
  reports unrecorded cwd markers that name the closing lane, and marker parsing
  round-trips Windows absolute `memory_root` values with backslashes.

## 0.11.1 - 2026-07-06

- Harden the per-root serialization lock for symlink-aliased memory roots: root keys now canonicalize through existing parent directories when the memory root itself does not yet exist, and nested lock holders compare held/requested roots by `realpath` before reacquiring the disk lock. This preserves reentrancy when an outer lock creates the root and an inner call reaches it through another spelling.
- Make shared-checkout lane warnings honest about runnable isolation: unbound same-repo lanes now recommend `--branch <name> --worktree` for independent files or dev servers, including at `lane-env` where `PORT` is exported, while keeping `--claim` as the ownership-review fallback.
- Suppress shared-checkout warnings when either the selected lane or the sibling lane is already worktree-bound, and add regression coverage for the symlink-root reentrancy and worktree-bound warning paths.

## 0.11.0 - 2026-07-03

Phase 8 concurrent multi-session lanes (stages S1–S4). Highlights: a per-root
serialization lock, per-session lane identity with no implicit current-lane
fallback, opt-in per-lane git branch/worktree binding, per-lane runtime
(port + temp-dir) isolation, and a structure-preserving grouped decision-index
generator. This release carries breaking changes to lane/root resolution and
lane-metadata shapes — see the `Breaking:` entries below.

- Add per-lane runtime assignment (D-282, D-284): every `start-session` computes, inside the memory-root lock, a lane port — the lowest `port_base + k * port_step` not recorded by any other active lane — and a lane temp directory `<tmp_base>/<root-key>/<lane-id>` (root-key: first 12 hex chars of the SHA-256 of the memory root's canonical realpath; defaults `port_base` 3100, `port_step` 1, `tmp_base` `os.tmpdir()/vibecompass-lanes`, overridable via a new validated top-level `runtime:` key in `project.yaml` whose invalid values warn and fall back). The assignment is recorded as a `runtime:` block map in the lane's `session.yaml` (local-only per D-278), projected presence-gated into `state/manifest.json.active_sessions` (pre-S4 lanes keep their shapes), printed by `start-session`, and consumed via the new `lane-env` command — D-277/D-280 lane resolution, POSIX `export` lines for `VIBECOMPASS_LANE_ID`/`VIBECOMPASS_LANE_PORT`/`VIBECOMPASS_LANE_TMPDIR` plus conventional `PORT`/`TMPDIR` aliases (`--no-conventional` omits them, `--json` for tooling), so `eval "$(vibecompass lane-env)"` makes unmodified dev servers pick up the lane's assignment. Assignment is lane coordination, not an OS-level reservation: no port is probed or bound, and process supervision stays out of scope. Because `lane-env` exports `TMPDIR=<laneTmpDir>` and `os.tmpdir()` reads it, the default temp base strips any `vibecompass-lanes` segment out of the resolved OS temp root before appending the namespace (D-284), so a lane started from inside a `lane-env` shell is a sibling of the exporting lane, never nested inside it — nesting would let closing the outer lane recursively remove the inner lane's active temp dir; a start-time warning surfaces the un-nesting. The temp dir is created before the first root write (a failure aborts with the root untouched), joins the git-binding rollback, and is removed at close only under D-279/D-281-style guards keyed to the recorded env-independent `<root-key>/<lane-id>` tail (`basename(dirname)` = root-key, final segment = lane id) plus absolute-path and cwd-outside checks — never a live-`os.tmpdir()` recompute, which the exported `TMPDIR` would poison (D-284); guard refusals keep the dir with a `Lane temp dir:` line plus guidance, a missing dir is benign crash residue, and lanes without a `runtime:` record close exactly as before.
- Add `refresh-decision-index` (D-283), a grouped structure-preserving generator for `decisions/INDEX.md`: the existing file is the source of structure — H1, preamble, rule blockquote, then `## <date> — <session>` groups each holding one `| # | Decision | Domain |` table — and anything the parser cannot round-trip byte-identically fails closed with named findings (the hand-maintained file is never "repaired"). Rows are collected from strict `### D-NNN — <title>` canonical headings (hyphen-only headings are reported, never silently dropped) and refresh appends only missing decisions, into the group matching the target label — default `<session_date> — Session <N> (<lane-id> lane)` from the D-277/D-280 lane resolution, or an explicit `--group` — creating the group at the tail when absent; a no-op refresh is byte-idempotent. `--check` validates canonical↔index correspondence (every canonical decision exactly once with matching title and domain link, no orphan or duplicate rows) without writing. `append-decision` now refreshes the index through this generator inside the same lock when a group label is determinable and otherwise keeps the hand-refresh reminder — the canonical append never fails because of an index refusal (a structural refusal or an fs-error throw both degrade to a named warning, so a retry can never duplicate the decision). `append-decision` and `refresh-decision-index` adopt the D-280 marker-supplied memory root when `--root` is omitted and resolve the group label tolerantly, but only the 2+-active-lane no-selection ambiguity degrades to "no label": an explicit `--session` naming a non-active lane, or a stale worktree marker, still fails the command closed (D-277/D-280) rather than silently appending. The docs-review flat `--refresh-index` generator (D-209) now refuses to overwrite an index that contains grouped `## ` headings and points at `refresh-decision-index` instead.

- Add opt-in per-lane git binding (D-279/D-281): `start-session --branch <name>` creates or reuses the branch in every bound `--repo` (branch state detected with two probes — `rev-parse --verify --quiet refs/heads/<name>` for existence and tip, `worktree list --porcelain` for checked-out state; branch names are normalized via `git check-ref-format --branch` and `@{` shorthand is rejected), and the boolean `--worktree` flag provisions per-repo worktrees under the fixed `<workspace>/worktrees/<lane-id>/<repo-id>` container with the lane marker written into the container. Preflight fails closed on undeclared or non-key-safe repo ids, non-repo or nested source dirs, unborn HEADs, branches checked out elsewhere (worktree mode), the D-266 memory-fork layouts in both containment directions, a workspace that itself sits inside a git work tree, an existing container, and a branch another active lane already binds on a shared repo; dirty sources, branch reuse, and cross-lane branch divergence warn. Ref creation is always its own command whose success establishes rollback ownership, so a branch that appears externally between preflight and provisioning — even at the same start commit — fails the create with no ownership record and is never deleted; a failed provision rolls back everything this call actually created (worktree remove with rm+prune fallback, `branch -D` only for owned refs, container/marker/lane files, CLAUDE.md and index restoration) so `start-session` stays atomic.
- Add close-side guarded worktree removal (D-281, replacing the interim close-session refusal): `close-session` removes a bound lane's recorded clean worktrees by default, licensed by the D-279/D-280 guards — the recorded path must sit inside the lane's recorded container, and the container marker must parse and match the lane's recorded token and lane id — so arbitrary path removal is refused. Removal is never forced: dirty worktrees, unverifiable containers, paths outside the container, and worktrees whose `git status` fails (a status failure counts as unknown, not clean) all survive with per-worktree guidance, and removal is skipped with guidance when the process cwd sits inside the target. Branches are never deleted at close. The container marker is removed token-matched only when no recorded worktree survives (otherwise it is kept as a fail-closed breadcrumb), the empty container is then removed non-recursively (a stray user file keeps it in place with a note, and a container the process cwd sits inside is never rmdirred), and recorded-but-missing worktrees remain benign crash residue. `close-session` also fails closed when the closing lane's `session.yaml` cannot be parsed — a null-degraded parse would hide recorded worktrees and destroy the removal-guard records while the worktrees survive. Relative recorded worktree paths are refused outright (guards and `git -C <source>` would resolve them differently). Note that gitignored files (e.g. `.env`) do not count as dirty — matching git's own unforced `worktree remove` semantics — and are deleted with a clean worktree; copy ignored local files out before closing. The close result and CLI print a `Worktree cleanup:` summary; marker-only lanes close exactly as before.
- Add the pre-close staleness set (A:192, D-281): `docs-update` now computes, for the selected lane, canonical decisions appended after the lane's frozen start-of-lane snapshot (named with their domain file), base revisions stale relative to the current source repo heads (bound repos compare against the recorded source checkout, not the lane worktree), finalized session notes materialized after lane start that mention the lane's declared scope (claimed paths matched against the note's backticked path references with repo scoping, feature slugs, or backticked `repo:path` references), and repo-scope-aware claimed-path overlap with other active lanes (an explicit `repo:` prefix pins a claim to that repo, an unprefixed claim can live in any repo its lane declares — `app:src/x` and `lib:src/x` never cross-flag). The set renders as a `Pre-close staleness set:` section in the docs-update plan (pieces that cannot be evaluated are named, not skipped), and `close-session` re-emits every entry as a `Pre-close staleness:` warning so mid-session and close-out see the same target set.
- Record git binding in lane metadata: `session.yaml` gains `branch`, `worktree_container`, `worktrees:`, `worktree_sources:`, and `base_revisions:` (captured at start for every claimed repo — bound repos record the created start point or reused branch tip, non-git dirs skip silently, unborn HEADs warn, non-key-safe repo ids fail closed instead of relaxing the parser); `state/manifest.json.active_sessions` lanes expose `branch` + `worktree_container` (omitted for unbound lanes); `write-lane-marker` refuses to rebind a lane that records a worktree container (D-281: a rebind would orphan the close-time removal guard).
- Breaking: root resolution for read-only surfaces and repo scans now matches lane-scoped commands (D-280): the compatibility preflight and `status` adopt the nearest valid marker's memory root when `--root` is omitted (previously always `cwd/.compass`, which emitted spurious warnings from marker-bound cwds), and `docs-update` resolves declared repo directories against the workspace (`dirname(rootDir)`) instead of the invoking cwd — from a worktree or nested cwd it previously scanned nonexistent paths and silently dropped every repo delta. `docs-update` also scans a git-bound lane's recorded worktrees (prefixed `repo-id:`) instead of the source checkouts for bound repos, and skips the unprefixed cwd scan when cwd is inside a recorded worktree.
- Quoted scalars in the simple-yaml subset now unescape symmetrically with the writers' `JSON.stringify` quoting (backslashes and embedded quotes round-trip; hand-authored non-JSON quoting keeps the historical naive slice).

- Add worktree lane markers (D-280): `.vibecompass-lane.yaml` written only by the new `write-lane-marker` command (S3 worktree provisioning becomes the second producer), recorded in the lane's `session.yaml` as a `lane_marker:` block map, token-matched for removal at `close-session`, and required to be path-disjoint from the memory root (ancestor, equal, and inside-root targets are refused).
- Breaking: resolve lane identity per D-277 in `close-session` and `docs-update`: an explicit `--session` wins (warning names both lanes when it overrides a marker; a non-active explicit lane now fails closed), then the nearest worktree lane marker walking up from cwd (stale markers fail closed, even when a single-lane fallback would have succeeded; mismatched-root markers are ignored with a warning), then the single active lane. `docs-update` / the exported `planDocsUpdate` previously succeeded at 2+ active lanes by silently using the root-global index pointer and now error without an explicit `--session` or marker.
- Breaking: `listProjectSessions().current` (and the `list-sessions` / `status` / `state/manifest.json.active_sessions` surfaces derived from it) can now be `null` when 2+ lanes are active and no valid pointer selects one, instead of fabricating the alphabetically-first lane.
- Infer the memory root from the marker when `--root` is omitted (explicit `--root` always wins; `cwd/.compass` remains the no-marker default), so lane-scoped commands run from a worktree cwd with neither `--root` nor `--session`; the tooling root follows the memory root's parent directory in that case.
- Remove the implicit current-lane defaults: `list-sessions`/status/state-manifest no longer fabricate a current lane from an unvalidated index pointer, and closing a lane never auto-promotes an alphabetical survivor — with 2+ survivors the pointer goes null until an explicit selection (a sole survivor is still promoted). This also fixes a partial-close crash when a stale pointer named a missing lane.
- Render the Current-session block as a derived multi-lane listing (one line per active lane plus the selected lane) whenever 2+ lanes are active, keeping the legacy five-field shape parse-compatible; generated agent/workflow guidance now teaches the D-277 resolution order and explicit reviewer lane selection (`review handoff <lane-id>`).

- Add a per-root serialization lock (mkdir-mutex under `state/` with owner tokens, release-only-own semantics, atomic rename-based reclaim of dead-process locks, and no stealing from live holders) so all package writers of shared project memory — session lifecycle, `refresh-workflow --apply`, docs-review apply paths, `apply-export`, `connect-hosted`, `sync-target`, state-manifest refresh, and managed agent-file sync — run one at a time per project-memory root (D-276).
- Add `append-decision`: an atomic append path that allocates the next D-number at write time from a staged `### D-NEXT — <title>` entry, plus `next-decision-id` as an advisory preview.
- Block `close-session` when duplicate decision IDs exist in canonical decision files; duplicates are surfaced for human repair, never auto-renumbered.
- Add `rebuild-active-index` to regenerate `sessions/active/index.yaml` from active lane directories with an explicit current-lane selection when multiple lanes are active (D-277).

## 0.10.8 - 2026-07-02

- Clarify generated docs-review workflow guidance so first passes establish breadth-first baseline coverage before optional scoped deepening.
- Add build-session guidance that tells builders to inspect relevant docs, decisions, coverage state, and source before feature work, then record, deepen, or explicitly defer documentation gaps before close-out.
- Print mode-aware hosted projection guidance during `close-session` / `end-session`: connected `local-primary` roots get an explicit `vibecompass push` reminder, `hosted-only` roots are directed through hosted/dashboard refresh, and `local-only` roots have no hosted push expectation.
- Expand close-session hosted guidance tests across local-primary with binding, local-primary without binding, hosted-only, and local-only modes.

## 0.10.7 - 2026-06-25

- Let `connect-hosted` attach hosted sync to existing `local-only` project-memory roots by promoting them to `local-primary`, so local-only users can run the hosted setup command copied from the app without first editing `project.yaml`.
- Print the mode promotion in CLI output and preserve existing `local-primary` / `hosted-only` behavior.
- Cover hosted-only passthrough, local-only promotion, and named-target promotion with CLI regression tests.

## 0.10.6 - 2026-06-22

- Add `docs-update` as a session-delta documentation maintenance planner that maps changed files, lane claims, session repos/features, new decisions, and package-owned generated/state surfaces to targeted architecture/decision/session follow-up.
- Print the same docs-update plan during `close-session` / `end-session` before the required document-maintenance checkpoint, while keeping semantic document authorship with the closing agent or human.
- Breaking: `close-session` / `end-session` and the `closeProjectSession` API now require document-maintenance checkpoint statuses for architecture docs, the decision log, and session handoff/scratch maintenance before a lane can be finalized.
- Surface shared docs-review architecture quality warnings for missing review metadata, evidence, blindspots, retrieval guidance, and repo scope in scanner/status output.
- Refresh `state/manifest.json.active_sessions` after session start, switch, and close commands so package-managed roots do not keep stale active-lane summaries.

## 0.10.5 - 2026-06-20

- Include compact docs-review evidence summaries in hosted review submissions, covering coverage score basis, source-inventory totals, documentation-plan totals, reconciliation deltas, producer stamps, and warning provenance.
- Bump docs-review to `VibeCompass Docs Review Prompt v7` and reject accepted coverage plans where `areas[].linked_inventory_ids[]` references inventory IDs missing from the same plan's `completeness_inventory[]`; hosted parsing now enforces the same contract under `hosted-docs-review-parser-v6`.
- Preserve optional `completeness_inventory[].repo_id` and `confidence` fields in accepted coverage-plan projections for hosted source-inventory filtering.

## 0.10.4 - 2026-06-19

- Add `vibecompass --version`, `vibecompass -v`, and `vibecompass version` CLI support.
- Make bare `vibecompass init` errors point users to `vibecompass init --guided`.
- Clarify guided first-session prompts so lane IDs are presented as short kebab-case slugs and reserved yes/no answers explain that pressing Enter accepts the suggested slug.
- Propagate declared project repo ids into the first lane opened by guided init.

## 0.10.3 - 2026-06-19

- Let `start-session` create a missing `## Current session` summary block in adopted existing `CLAUDE.md` files instead of failing after guided init.
- Use the local calendar date, not UTC, when naming the starter `project-memory-initialized` session note during init.

## 0.10.2 - 2026-06-19

- Add a package-owned docs-review source inventory scanner that writes `state/docs-review-source-inventory.json`, includes scanned subsystem inventory in the review prompt, and records `scanned_unaccounted` / `source_unavailable` reconciliation warnings without changing the primary coverage score basis.
- Add an accepted docs-review documentation-plan projection at `state/docs-review-documentation-plan.json`, preserving plan titles, purposes, parent groups, baseline/deepening scope, linked inventory ids, evidence, anchors, and producer stamps as derived state.
- Add `docs-review --source-root <id=path>` so Git-backed repos can be scanned from local checkouts for a run without committing machine-local paths to `project.yaml`.
- Add a source-inventory concurrency stress test script and run it during `prepublishOnly` to guard symlink root-containment regressions.
- Ignore common OS metadata files such as `.DS_Store` during source inventory scans so package evidence does not create false route/API items.
- Collapse nested `config/<group>/**` source-inventory evidence into one platform subsystem per config group instead of fragmenting every leaf config file into its own item.
- Report all dangling `completeness_inventory[].coverage_area_ids[]` references in one docs-review apply error and prompt agents to fix them at the plan gate.
- Clarify docs-review coverage reporting so scores are described as evidence/completeness-inventory accounting when present, not doc-count accounting.

## 0.10.1 - 2026-06-14

- Add completeness-inventory guidance to docs-review so coverage plans account for accepted, deferred, and missing subsystems instead of silently omitting large areas.
- Score accepted coverage against the optional completeness inventory denominator when present, with a backwards-compatible fallback for older coverage plans.
- Add soft parser warnings for modern coverage plans that omit completeness inventory or under-explain accepted/deferred/missing inventory items.
- Add prose-only surface matrix guidance for feature docs while keeping `systems[]` as derived overview metadata rather than a second projected graph.

## 0.10.0 - 2026-06-14

- Make docs-review prompts mode-aware: interactive AI sessions stop at the coverage-plan approval gate, while `--run-local` and hosted single-turn runs emit fenced proposal material for later apply/proposal review.
- Clarify that pre-approval coverage plans are proposed scope, not accepted output, so agents should not label proposed areas `accepted` before user approval.
- Add docs-review Stage 0 quality guidance: topology-aware taxonomy rules, re-review anchoring, prior-doc reuse/update/split/merge/defer/replace classifications, and concrete evidence requirements.
- Preserve optional topology, taxonomy, and anchor classification fields in accepted coverage-plan projections.
- Surface quality warnings for architecture docs that keep generic evidence metadata instead of concrete repo:path references.
- Add Stage 1 backbone guidance for topology, core feature inventory, user journey map, project systems map, coverage/quality summary, and minimal optional derived project-map `systems[]` metadata.
- Update generated docs-review workflow guidance and prompt regression coverage for the interactive vs single-turn split, Stage 0 anchoring contract, and Stage 1 backbone outputs.

## 0.9.2 - 2026-06-14

- Clarify docs-review acceptance gates so agents state when no architecture docs have been applied yet and only report completion after apply succeeds.
- Render local folder repo sources correctly in generated agent files instead of showing `null`.
- Fix false agent-file drift in `status` after `sync-agents` when managed files are already current.

## 0.9.1 - 2026-06-14

- Make local docs-review prompts self-contained by printing the accepted output file, root-scoped apply command, and same-version `npx` fallback the agent should run after user acceptance.

## 0.9.0 - 2026-06-14

- Add explicit local folder sources for non-Git projects: `project.yaml.repos[]` may use `source: local` plus `path`, and `init` accepts `--repo-local <id=path>`.
- Keep blank Git remotes invalid, but report an actionable `--repo-local` hint when `--repo <id=remote>` resolves to an empty value.
- Update guided init, starter docs, status, scanning, and read-model output so local-source roots validate and render cleanly.
- Bump docs-review to `VibeCompass Docs Review Prompt v3`, requiring first-pass docs to include a user journey, project/system map, and core journey-facing feature summaries.
- Add `vibecompass-project-map version=1` support inside `architecture/overview/project-shape.md`, including nested-fence parsing so generated overview docs can round-trip the machine-readable journey map block.

## 0.8.0 - 2026-06-12

- Add named sync targets (D-236): `connect-hosted --target <name>` binds one project root to multiple hosted environments (for example `dev` on localhost and `prod` on vibecompass.dev).
- Add a `sync-target` command to list named targets and switch the default; flat `sync` fields in project.yaml always mirror the default target so older CLIs keep working.
- Add `--sync-target <name>` to `push`, `pull-preview`, `pull-export`, and `docs-review` for per-command environment selection; unknown target names error instead of falling back.
- Partition local sync cursor state per target (D-237): each target keeps its own last-pushed revision and pull previews, identity-checked against its URL and project id, so one environment's history can never become another environment's baseline.
- Carry the existing sync history over when a flat binding is converted into its first named target with the same URL and project id.
- Record the submitted sync target in the docs-review marker so `--poll-hosted` stays pinned to the environment the run was submitted to.

## 0.7.0 - 2026-05-30

- Add `docs-review --rebuild` with dry-run preview, scoped architecture paths, and archive-based stale-doc preparation.
- Simplify the npm README into a short package entrypoint with links to the developer docs.

## 0.6.0 - 2026-05-25

- Bump docs-review to `VibeCompass Docs Review Prompt v2`.
- Add a staged docs-review workflow: evidence inventory, coverage plan, bounded doc generation, and apply/verify.
- Add retrieval-oriented metadata expectations so generated architecture docs are useful future context without requiring broad token-heavy loads.
- Add soft `oversized_architecture_doc` warnings for accepted architecture docs over the 12000-byte budget.
- Include package-owned workflow registry files in the npm tarball.

## 0.5.0

- Previous published release.
