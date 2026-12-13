<p align="center">
  <a href="https://vibecompass.dev">
    <img src="https://raw.githubusercontent.com/jack-whimvy/vibecompass/main/brand/logo-a4.png" alt="VibeCompass" height="96" />
  </a>
</p>

# @vibecompass/vibecompass

Local-first project memory for AI coding sessions.

VibeCompass creates a `.compass/` project-memory root with architecture docs,
decision logs, session notes, and agent instructions so Claude Code, Codex,
Cursor, and Copilot can pick up where the last session left off.

Full docs: https://vibecompass.dev/developers

## Install

Most people can run VibeCompass without installing it globally:

```bash
npx -y @vibecompass/vibecompass@latest --help
```

Or install it globally if you want the shorter `vibecompass` command:

```bash
npm install -g @vibecompass/vibecompass@latest
```

Requires Node.js 20+.

## Quick Start

### Easiest path: ask your AI coding tool

Open Claude Code, Codex, Cursor, or Copilot in the project folder you want
VibeCompass to remember, then paste:

```text
VibeCompass is project memory for vibe coding. Use the npm package
@vibecompass/vibecompass@latest.

Please set it up in this project:
1. Run the needed VibeCompass commands with npx.
2. Initialize project memory with guided setup.
3. If this folder is not a Git repo, use a local folder source.
4. Start a named session lane for this setup work.
5. If you run docs review, continue until either architecture docs are applied
   or you are waiting for my explicit coverage-plan approval. Do not call docs
   review done just because the marker was created.
6. Tell me which files changed, whether docs were actually applied, and what I
   should review next.

Do not ask me to paste secret tokens into chat.
```

After setup, start a fresh AI session in the same project and type:

```text
docs review
```

That asks the AI to inspect your code and create the first real architecture
docs. If it asks you to approve a coverage plan, approve it or ask for changes;
the package prints the output file and exact apply command after the accepted
docs are ready.

### Terminal path

Run this from your project folder:

```bash
npx -y @vibecompass/vibecompass@latest init --guided
```

If the folder is not a Git repo, use a local folder source:

```bash
npx -y @vibecompass/vibecompass@latest init \
  --root .compass \
  --name "My Project" \
  --mode local-primary \
  --repo-local app=.
```

Check what to do next:

```bash
npx -y @vibecompass/vibecompass@latest status --root .compass
```

`status` also warns when a repository `project.yaml` lists has no folder
where the package looks for it (beside the memory root, at its `path`, else
at its id) or isn't a git repository's top level, and when the memory root is
in no git repository, so project memory keeps no history. A single-repository
project whose memory root sits inside its repository lists that repository
with `path: .`. The warnings change neither the `Status:` line nor the exit
code.

Start a builder session:

```bash
npx -y @vibecompass/vibecompass@latest start-session \
  --root .compass \
  --id feature-lane \
  --working-on "Build the next feature"
```

Generate evidence-backed architecture docs:

```bash
npx -y @vibecompass/vibecompass@latest docs-review --root .compass --guided
```

Close the session. The note's file name keeps at most 80 characters of the
title, and its heading keeps the whole title:

```bash
npx -y @vibecompass/vibecompass@latest close-session \
  --root .compass \
  --session feature-lane \
  --title "Feature Lane" \
  --completed "Shipped the slice" \
  --architecture-docs updated \
  --decision-log not-needed \
  --session-maintenance updated \
  --next-step "Review and publish"
```

## Common Commands

```bash
# Create or inspect project memory
npx -y @vibecompass/vibecompass@latest init --guided
npx -y @vibecompass/vibecompass@latest status --root .compass

# Session workflow
npx -y @vibecompass/vibecompass@latest start-session --root .compass --id auth-flow --working-on "Auth flow"
npx -y @vibecompass/vibecompass@latest list-sessions --root .compass            # --json for the machine-readable lane inventory
npx -y @vibecompass/vibecompass@latest continue-session --root .compass         # resume the open lane; name it with 2+ lanes: continue-session auth-flow
npx -y @vibecompass/vibecompass@latest start-session --root .compass --id plan-refresh --working-on "Refresh the plan" --role project-manager   # a project manager's own lane; --role defaults to builder
npx -y @vibecompass/vibecompass@latest start-session --root .compass --id auth-flow --working-on "AUTH2" --plan-task "architecture/auth/auth-plan.md#AUTH2"   # link the lane to a plan task; quote it, # is a zsh glob character
npx -y @vibecompass/vibecompass@latest switch-session auth-flow --root .compass
npx -y @vibecompass/vibecompass@latest docs-update --root .compass --session auth-flow
npx -y @vibecompass/vibecompass@latest review-check --root .compass --session auth-flow   # parse and check the lane's review log without closing; --json; exits 1 on a failed check
npx -y @vibecompass/vibecompass@latest review-settings --root .compass --check block --round-cap 5   # the review check (warn, block, off) and cap (1 to 10); with neither flag it prints the settings
npx -y @vibecompass/vibecompass@latest ready-for-review --root .compass --session auth-flow   # the builder marks a round ready for review
npx -y @vibecompass/vibecompass@latest review-relay --root .compass --session auth-flow --reviewer-model <model>   # the owner relays review rounds (macOS)
npx -y @vibecompass/vibecompass@latest dispatch start --root .compass --session auth-flow --prompt prompt.md --sha256 <digest>   # the owner's go: start the lane's builder headless (macOS)
npx -y @vibecompass/vibecompass@latest close-session --root .compass --session auth-flow --title "Auth Flow" --completed "Built auth" --architecture-docs updated --decision-log not-needed --session-maintenance updated --next-step "Review"

# Resuming: an active lane is an open session, not a crash. continue-session
# keeps the lane's opening date and session number, records resumed_at/resume_count
# in session.yaml, appends a dated "Resumed" line to wip.md, moves the index current
# hint and the Current session block to the lane, and prints the files to read next
# plus resume-staleness warnings. With two or more active lanes and no worktree
# marker it fails closed and prints the lane inventory instead of guessing;
# start-session --id <existing-lane> fails closed and points at continue-session.
# A lane keeps the role it was opened with: continue-session prints it and
# takes no --role, list-sessions names a project-manager lane's role, and
# list-sessions --json gives every lane's. A lane without the field is a builder lane.
npx -y @vibecompass/vibecompass@latest continue-session auth-flow --root .compass --working-on "Auth flow, phase 2"

# Plan task links: --plan-task "<plan-path>#<ID>" (repeatable) names a task
# line in a plan's ## Next steps (`- [ ] <ID> — <scope>`). start-session
# validates every link before it writes anything, stores them as plan_tasks in
# session.yaml, and adds the plan to the lane's architecture_docs; a ticked task
# warns and is kept. continue-session --plan-task adds links, and nothing removes
# one. list-sessions prints a "tasks:" line under a linked lane (planTasks in
# --json), and close-session writes the note's ## Plan tasks section and reminds
# you to tick each task once it is merged and verified. It ticks nothing itself.
npx -y @vibecompass/vibecompass@latest continue-session auth-flow --root .compass --plan-task "architecture/auth/auth-plan.md#AUTH3"

# Session brief in the lane, opt-in: with
# project.yaml `brief: { enabled: true }`, start-session and continue-session
# write sessions/active/<lane-id>/brief.md — the memory the lane's task should
# start from, with a YAML header binding the inputs it read. continue-session
# keeps a current brief and regenerates a stale one; a brief failure is a
# warning, never a failed start or resume. Without the setting nothing is
# written, and --no-brief skips it for one command. brief --write briefs any
# lane on request; `brief.exclude` lists root-relative globs no brief may read.
npx -y @vibecompass/vibecompass@latest brief --root .compass --session auth-flow --write   # write or regenerate it
npx -y @vibecompass/vibecompass@latest brief --root .compass --session auth-flow --check   # current or stale, and why

# Optional git binding for a lane: create/reuse a branch in each bound
# repo. A new branch starts at the checkout's HEAD, or at its upstream when
# HEAD is behind it: start-session fetches that one upstream first (no other
# ref, no prompts, a 15-second limit) and says where the branch started and
# why; offline it compares with the upstream as last fetched. On Windows it
# doesn't fetch: run git fetch first to start from the remote's latest. An
# existing branch is used as it is. --worktree provisions per-repo worktrees under
# <workspace>/worktrees/<lane-id>/<repo-id> with the lane marker in the
# container, so commands run from inside a worktree need no --root/--session.
# At close, close-session removes the recorded worktrees when they are clean
# (guarded, never forced; branches are never deleted); dirty or in-use
# worktrees survive with guidance and the lane marker stays as a breadcrumb.
# Gitignored files (e.g. .env) do not count as dirty and are deleted with a
# clean worktree — copy ignored local files out before closing. Git does the
# removal with no time limit, so a large node_modules can take a while; it
# keeps locked worktrees and worktrees with submodules.
# close-session and docs-update also print a pre-close staleness set: new
# decisions since lane start, stale base revisions, newer finalized notes
# that mention the lane's scope, and claim overlap with other active lanes.
npx -y @vibecompass/vibecompass@latest start-session \
  --id auth-flow \
  --working-on "Auth flow" \
  --repo app \
  --claim src/app/auth \
  --architecture-doc architecture/product/auth/login.md \
  --decision-domain-file cross-cutting.md \
  --branch feature/auth \
  --worktree

# Per-lane runtime isolation: every lane gets its own port and temp
# dir at start (recorded in the lane's session.yaml; defaults configurable
# under project.yaml runtime: port_base/port_step/tmp_base). Export them into
# a shell — includes conventional PORT/TMPDIR aliases so unmodified dev
# servers pick them up — before running dev servers or build tools, so
# parallel lanes never fight over ports or temp paths. close-session removes
# the lane temp dir (guarded; the port record vanishes with the lane).
eval "$(npx -y @vibecompass/vibecompass@latest lane-env)"

# Agent instruction files: sync-agents and refresh-workflow --apply write
# each file's whole managed block. start-session, continue-session,
# switch-session, and close-session write only its project facts (the memory
# root's path, the project name, and the Project Snapshot: latest session,
# latest decision, repos) and create a missing file, so a package upgrade
# changes the block's instructions only when you refresh. They say when an
# existing block's instructions differ from the running package's. Text you
# keep after the block, and the gap before it, stay as they are.
npx -y @vibecompass/vibecompass@latest sync-agents --root .compass

# Secret check: the check push runs before it uploads, over the whole root;
# prints path, line, and rule, never the matched text; exits 1 on a match no
# record allows (see Hosted Sync › Secret check before push)
npx -y @vibecompass/vibecompass@latest secret-check --root .compass

# Decision log maintenance: append-decision allocates the D-number at write
# time and refreshes the grouped decisions/INDEX.md when it can label the
# group from the lane context (structure-preserving — hand-authored
# session group headings are preserved verbatim; unparseable structure fails
# closed). refresh-decision-index --check validates the index against the
# canonical decision files without writing.
npx -y @vibecompass/vibecompass@latest append-decision --root .compass --target cross-cutting.md --entry staged-entry.md
npx -y @vibecompass/vibecompass@latest refresh-decision-index --root .compass --check

# Session brief (read-only): the memory a task should start from, packed into
# an estimated token budget, with a complete/partial/incomplete/no-match status
# and follow-up reads. Decisions always appear with their declared successors.
npx -y @vibecompass/vibecompass@latest brief --root .compass --task "Change the refresh denial message" --files app:src/lib/entitlements.ts
npx -y @vibecompass/vibecompass@latest brief --root .compass --session auth-flow --budget 3000 --json

# Targeted and comprehensive architecture docs maintenance
npx -y @vibecompass/vibecompass@latest docs-update --root .compass --session auth-flow --changed app:src/auth/login.ts
npx -y @vibecompass/vibecompass@latest docs-review --root .compass --guided
npx -y @vibecompass/vibecompass@latest docs-review --root .compass --guided --source-root app=../app
npx -y @vibecompass/vibecompass@latest docs-review --root .compass --apply-output

# Rerun docs review from an archived architecture-doc slate
npx -y @vibecompass/vibecompass@latest docs-review --root .compass --rebuild --path architecture
npx -y @vibecompass/vibecompass@latest docs-review --root .compass --rebuild --apply --stale-policy archive --path architecture
```

## What It Creates

```text
.compass/
  project.yaml
  context.md
  architecture/
  decisions/
  sessions/
  state/
```

Docs review writes derived state under `state/`, including scanned source
inventory, accepted coverage, and the accepted documentation-plan projection.
`init` adds `state/` and `sessions/active/` (local-only lane scratch) to the
root's `.gitignore`. A command that fails in a folder that is not a project
memory root yet leaves nothing behind there.

Generated agent files can also include managed VibeCompass blocks:

```text
CLAUDE.md
AGENTS.md
.cursorrules
.github/copilot-instructions.md
```

## Prompt Commands

After setup, use these phrases inside your AI coding tool:

- `start session`
- `continue session`
- `join as reviewer`
- `join as project manager <plan-path>`
- `planning mode`
- `review handoff`
- `address review`
- `docs update`
- `close session` / `end session`
- `docs review`

Three session roles share a project. The builder (`start session`,
`continue session`) works in a lane. Before it runs or hands over a release,
merge, publish, or push command, and before it asks the owner to decide, it
re-reads the notes finalized since its lane opened and other open lanes'
scratch files. The reviewer (`join as reviewer`, `review handoff`) evaluates the
work, and a pass writes only the lane's `wip.md` › `## Review log` and
`handoff.md` › `## Reviewer → Builder`. A pass counts only when a reviewer the
owner started runs it; an agent the builder launches or directs does the
builder's own checks. The project manager (`join as project
manager <plan-path>`) plans tasks, writes each build lane's prompt, and checks
close reports, following the generated `workflows/project-manager.md`. It needs
no lane for that, and changes project memory only in short lanes of its own,
opened with `start-session --role project-manager`. A lane resumes in the role
it was opened with, and `start session` never resumes a project-manager lane.
Each build prompt links its lane to the plan's tasks with
`start-session --plan-task "<plan-path>#<ID>"`, and the finalized note lists
them under `## Plan tasks`.

The npm package owns the file mechanics. Your AI session owns reading the
workflow files, updating handoffs, and applying reviewed changes. Use
`docs review` for the broad baseline and scoped deepening work; use
`docs update` / `vibecompass docs-update` for ordinary session-delta
maintenance tied to the current lane.

## Review Record

Passes, responses, and the owner's choices are line records in the lane's
`wip.md` › `## Review log`; `context.md` › Review log format has the grammar
and a worked example:

```text
## Review log
- pass 1 | 2026-10-20 10:42 PDT | Codex (GPT-6) | the four draft decisions | findings
  - R1.1 | P2 | open | the owner line doesn't say who writes it
- response 1 | 2026-10-20 11:05 PDT | Claude Opus 5.5
  - R1.1 | P2 | accepted | item 2 now says the builder writes it in the owner's words
- pass 2 | 2026-10-20 11:40 PDT | Codex (GPT-6) | pass 1 responses; the docs | no findings
  - R1.1 | P2 | confirmed | fixed in item 2
```

`close-session` checks the record before it writes anything: at least one pass,
no malformed line, and no open finding the owner hasn't deferred. At the round
cap the builder stops and reports the open findings; a pass past the cap needs
no owner line, because the owner starting its reviewer is that choice.
`project.yaml` › `metadata.workflow.review` sets what a failure does and the
cap:

```yaml
metadata:
  workflow:
    review:
      check: warn     # warn (default): close and record the failures; block: refuse to close; off: skip
      round_cap: 3    # 1 to 10, default 3
```

Choose the cap at setup with `init --review-round-cap <n>` (guided setup asks;
pressing Enter keeps the default and writes nothing), or later with
`vibecompass review-settings --round-cap <n>`, which writes the key and keeps
every other one. `vibecompass review-settings --check <warn|block|off>` sets
the check the same way; give both flags to set both in one write. A value the
command doesn't take is refused before anything is written.
`vibecompass review-settings` on its own prints the check and the cap in
effect, with `(default)` after one that comes from the package's default. The
check uses a new value at once; `context.md` shows it after the next
`refresh-workflow --apply`.

A project manager asks you to choose both at its first sitting in a project,
before its first build prompt, and sets your choice in a short lane of its
own, writing both keys even when they equal the defaults so a later sitting
doesn't ask again. With the default `warn`, a lane closes with review findings
still open and the note records them, so a dispatched lane's close can go
through with them; `block` stops that close for you.

The finalized note gets a `## Review` section with the check line, the passes
and reviewers, one line per finding, and the owner's choices, and each deferred
finding joins its next steps; `close-session --review-note "<text>"`
(repeatable) adds a line to that section. `vibecompass review-check --session <lane-id>`
runs the same check on an open lane. Only the owner closes past a failed check:
`close-session --review-override "<the owner's reason>"`, which the note
records.

## Review Relay (optional, macOS)

The review relay replaces your copying between a builder terminal and a
reviewer terminal, not your decisions. You run it for one lane:

```bash
# The builder marks a round ready (it fingerprints the handoff, the review log, and the work):
vibecompass ready-for-review --session auth-flow
# You relay the review:
vibecompass review-relay --session auth-flow --reviewer codex --reviewer-model <model>
```

- **The mark.** `ready-for-review` writes `sessions/active/<lane-id>/ready.json`
  with SHA-256 fingerprints of `handoff.md` › `## Builder → Reviewer`, of
  `wip.md` › `## Review log`, and of the work: each lane worktree's `HEAD`, its
  staged diff, its tracked files as they are in the working tree, its untracked
  files, and each checked-out submodule's work the same way, plus each `--path`
  you name (`<repo-id>:<path>` or a path in the memory root) for shared files
  outside the worktrees. It is refused while a finding waits for the builder's
  response. When it runs inside Claude Code, it records that conversation.
- **The reviewer** is Codex (the default) or Claude Code, started read-only on
  your own sign-in: it answers in a fixed JSON form and writes no file. The
  relay checks the answer (exactly one verdict for each finding waiting for the
  reviewer) and writes it as the pass, in the reviewer's two sections only. A
  reviewer runs only on an exact version listed as supported for your platform,
  each listed once its read-only checks held (on macOS: Codex 0.171.0 and
  0.177.3); an unlisted version, even one between two listed ones, stops
  before launch, and you review by hand as before. A newer Codex is listed
  only by a package release that ran the checks on it, so update Codex to a
  listed version, not past it. Each version is listed with the model its
  checks ran on, since a model's own settings decide the reviewer's tools:
  0.171.0 with `gpt-6.2-astra`, 0.177.3 with `gpt-6.3-astra`. Name that model
  with `--reviewer-model`; another model, or none, is refused before the
  reviewer starts, and the refusal lists the pairs. The
  refusal names the path of the `codex` that ran, every other `codex` on PATH
  by path (never run, so its version isn't read; check one with its own
  `--version`), and the fix: put the folder of a listed version first on PATH,
  or install one there. The Codex reviewer runs with goals, image generation,
  the sleep tool, the sub-agent feature, and web search turned off, and with
  approval `never`, so it can't ask to escalate, and a sub-agent it starts
  can't choose a model or effort of its own, so it runs on the reviewer's
  model; the tools no setting turns off (sub-agents, asking the user,
  `apply_patch`, the clock, and MCP
  resources) stay bounded by the read-only sandbox, a headless run, and no MCP
  server, and the checks that list a version probe each. A reviewer thread
  resumes only under the Codex version and the core's launch that started it,
  so the first pass after you update either starts a fresh thread. No
  Claude Code reviewer version is listed yet: its read-only `git` commands can
  run helpers a repository's own configuration names, which nothing confines to
  reading. The builder needs Claude Code 2.1.318 or later. For programmatic Codex use, OpenAI
  recommends signing in with an API key.
- **The reviewer's effort.** The relay starts Codex without your Codex
  settings, so it runs at the model's own default level unless you name one:
  `--reviewer-effort <level>` (for example `medium`, `xhigh`, or `max`) passes
  `model_reasoning_effort` to that run's turns. The level must be one the model
  lists in Codex's bundled catalog (`codex debug models --bundled`); any other
  stops before anything starts, with the levels the model takes. The pass
  names the level it asked for.
- **The builder's turn** may run the lane's own commands (`ready-for-review`,
  `review-check`, `list-sessions`, `lane-env`) in every mode, spelled with the
  CLI the relay runs, which is also how its fixed text names the next mark. It
  gets the lane's port and temp dir; scratch it needs in a later turn belongs
  in that temp dir.
- **Two modes.** When the mark names a Claude Code conversation and you have
  closed it, the relay loops: a pass, then a fixed `address review` turn in that
  conversation, until a clean pass or the cap. It asks you to confirm that the
  conversation is closed and was started in the folder it prints
  (`--conversation-closed` confirms both). Otherwise, or with `--one-pass`, it
  runs one pass and stops; you type `address review` in the builder's window.
  `--confirm-each-round` waits for your Enter before each builder turn. After
  the Enter, and again as each builder prompt goes out, the relay reads the
  mark and the log; a mark made meanwhile means no prompt is sent. If a newer
  mark names another conversation, or none, the loop stops before any turn.
- **Stops.** Every stop prints the reason, the open findings, your choices, and
  in the loop `claude --resume <id>`, which continues from the relayed turns.
  Each command a choice names runs as printed, from any folder, with the
  options you started the relay with (all but `--conversation-closed`, which
  it asks again). At
  the cap, `--past-cap` runs one more pass, recorded with an owner line. A
  failure, an invalid answer, a change to the work during the review, a refused
  builder action, or a timeout (45 minutes for a reviewer turn, 60 for a builder
  turn) stops it with no retry. A usage limit stops it by name: Claude Code's
  `rate_limit_event` with status `rejected` in a turn that failed, or Codex's
  usage-limit message in a failed turn. In `default` mode the builder can't ask you
  mid-turn, so a command your project doesn't allow (a test run, say) is refused
  and stops the loop: allow it in the project's Claude Code settings, or run with
  `--builder-mode auto`. Each run's stops are kept in `relay.json`, not only the
  last.
- **Limits.** The relay never closes, pushes, merges, publishes, or releases.
  In its builder turns, pushes are rewritten to fail, `gh` has no sign-in, and
  `close-session`, `review-relay`, and the hosted commands refuse. It reads no
  command, path, mode, or model from a committed file, and passes no bypass
  mode. Its own `git` reads start no fsmonitor, hook, filter, or fetch, and a
  read that needs an object a partial clone lacks refuses instead.
  `close-session` refuses while a relay runs or left a write or turn
  unfinished; `review-relay --session <lane-id> --recover` finishes it. A turn
  whose process it couldn't record stays reserved while a process carrying
  that turn's id in its environment runs, or while the relay can't look; with
  none found, `--recover` asks you to settle it. No other session's process is
  named. The mark and the relay's state live in the
  lane folder and go at close.
- **Platforms.** macOS only until a Linux run is recorded; `ready-for-review`
  and the lane's stage (`list-sessions`) work everywhere. An install that never
  runs the relay sees no change. The relay refuses while a dispatched run holds
  the lane, or left a run unsettled (Dispatch).

## Dispatch (optional, macOS)

The dispatch lets you correspond with one project manager conversation while
the package starts the lane's builder headless and the relay follows it. The
project manager prepares each command; you give the go with your own `!` line
in that conversation (or Claude Code's permission dialog, under an ask rule
you add), on the exact command:

```bash
# Before a project's first go: can the dispatch run here? (read-only)
vibecompass dispatch check --root .compass
# Print the prompt and its digest, then give the go:
cat prompt.md; shasum -a 256 prompt.md
vibecompass dispatch start --session auth-flow --prompt prompt.md --sha256 <digest> --reviewer codex --reviewer-model <model>
# The project manager waits for each stop in the background (read-only):
vibecompass dispatch wait <run-id>
# Answer a question, or close the lane, with your go:
vibecompass dispatch answer --session auth-flow --text "Use the existing schema."
vibecompass dispatch answer --session auth-flow --close --text "Close the lane."
# At the review cap with findings open: one more pass past it, in one go:
vibecompass dispatch answer --session auth-flow --text "One more pass." --past-cap --reviewer codex --reviewer-model <model>
```

- **Before the first go,** `vibecompass dispatch check` reports, read-only,
  whether the dispatch can run in this project with the Codex reviewer: macOS;
  the `claude` and `codex` the OS runs, with their paths and versions, and
  every other install by path (never run); Claude Code against the dispatch's
  minimum (2.1.330) and Codex against the listed versions; which of your
  settings files hold the ask rules; and the review check and cap with where
  each comes from. It exits 0
  when the dispatch can run, and 1 with what's missing. The ask rules and the
  review settings are reported, never required: they're your choice. Run it,
  and give each go, from the project's tooling root, where the dispatch
  starts the tools: on macOS and Linux, when PATH has a relative entry (an
  empty one included), which resolves from the folder a command runs in, the
  check run from another folder looks nothing up and runs nothing, names the
  tooling root, and isn't ready. On Windows, where the dispatch doesn't run,
  the check looks the tools up as before from any folder.
- **A go** is your own act on the exact command. The command line carries
  everything it approves: the lane, the mode (`auto` by default, or
  `acceptEdits` or `default`), the reviewer and model, and every word sent to
  the builder; a lane start names its prompt file and that file's SHA-256, and
  a file that changed is refused. Words in the conversation ("go", "sounds
  good") are not a go. `vibecompass dispatch ask-rules` prints ask rules
  (`Bash(* review-relay)`, `Bash(* review-relay *)`, and the same for
  `dispatch start` and `dispatch answer`) you can add to your own settings, so
  an attempt by the project manager raises the permission dialog; the package
  writes no settings. After the rules it says which of your settings files
  already hold them (your user settings, and the project's `.claude/settings.json`
  and `.claude/settings.local.json`), reading only each file's
  `permissions.ask` list and printing nothing else from them. They match the command's words as words of the command
  line, so a path such as `review-relay.md` doesn't ask. Claude Code removes
  quotes before it matches a rule, so a search whose pattern is exactly the
  words still asks, quoted or not. If you added the earlier rules, which match
  any text that holds the words, replace them. Nothing on the machine
  can tell your `!` from the agent's own command, so a go record proves that a
  go command ran, from which conversation, not who ran it.
- **Each go** checks first (the digest, Claude Code 2.1.330 or later, the
  lane, any live run or relay, and any relay turn a stopped relay left
  unsettled, which `review-relay --recover` settles) and records nothing on a
  refusal. Then it
  records the go under `state/dispatch/`, starts the run detached, and prints
  the run's id: neither your `!` line nor the project manager waits on it.
- **The builder's turns** pass `--permission-prompts none`, so a turn can't
  ask mid-turn: it ends with its question as its last message, and your answer
  goes in a later turn inside the fixed frame "The owner answers:". The first
  turn starts the conversation with the prompt's checked bytes; each later one
  resumes it. The inherited `CLAUDE*` variables are dropped, the lane's own
  commands are allowed in every mode, and `npm publish`, `gh pr merge`,
  `gh release`, running the relay, and running the go commands are denied
  (the rules match running them, as the ask rules do, so the builder can still
  work on files that name them; a search whose pattern is exactly the words is
  still refused: quoted, the run counts it as an ordinary refusal, and bare,
  as a step out of bounds that stops the run); go commands
  also refuse inside any
  dispatched or relayed turn. `bypassPermissions` is never passed.
- **What the builder does at a refusal.** `context.md`'s builder workflow has
  a dispatched builder, its relayed turns in the run included, stop and report
  when Claude Code refuses a command or auto mode gives it no verdict, and
  never send it again in another form. It keeps the relay's and the go
  commands' names out of every command's text: it edits text that holds them
  with its file-editing tool, searches for them with `grep -f` and a pattern
  file, commits with `git commit -F`, and, in the close go's turn, runs a
  close-session whose text must hold one from a script that runs only
  close-session. A relayed builder turn also refuses any command whose text
  holds `close-session` or another pattern from its deny list, so a
  dispatched builder writes each commit message to a file for
  `git commit -F`. The turn that opens a lane has no lane variables yet, so
  the builder reads them with `lane-env --root <root> --session <lane-id>`,
  and it ends every process it starts before its turn ends.
- **Effort levels.** A go may name `--reviewer-effort <level>` with its
  reviewer (as the relay takes it) and `--builder-effort <level>` (`low`,
  `medium`, `high`, `xhigh`, or `max`, Claude Code's `--effort`) for every
  builder turn of its run, relayed turns included. Each is checked before
  anything is recorded or started: Claude Code would only warn about an
  unknown level and run at its default, so the dispatch refuses it first. With
  none named, the builder follows your own
  Claude Code settings and Codex the model's default. An answer that names no
  level takes the lane start's, as with `--mode`. The run's line and the note's
  `Go:` lines name the levels.
- **The relay** follows each turn that marks a round, when the go names a
  reviewer, in the same run and holding the run's locks, up to the cap. A
  refusal outside the deny lists, in a turn that still answered and marked, is
  reported and the run goes on; any other refusal stops it.
- **Past the cap,** one go covers one pass: `dispatch answer --past-cap` with
  a reviewer, taken once the lane has run the cap's passes and refused below
  it, with nothing recorded. Its turn tells the builder that your go covers
  one pass past the cap; the builder answers any finding that waits for it and
  runs `ready-for-review`, again even over a mark that still stands, with a
  `--path` for every file outside the lane's worktrees that the work under
  review changed (not only the paths its last mark named). The go covers the one pass it names: if the
  lane's log holds another count of passes when the relay starts, no pass
  runs. The relay
  then runs that one pass, recorded with an `another round` owner line as
  `review-relay --past-cap` records it, and stops: at once when the pass is
  clean, or, when it leaves findings, after the builder's answer to it. A turn
  that ends without a new mark runs no
  pass. A stop at the cap with a finding waiting for the reviewer prints this
  go first; where a mark already waits, it also prints the relay's own
  `--past-cap` command, which runs in your terminal until it ends.
- **Each stop** prints the reason, the builder's whole last message, any
  refusals, the open findings, and the choices, each with its exact go.
  `dispatch wait` reads it from the run's record, or from the run history once
  a closed lane's state is gone; nothing removes a history line. It exits 0
  whenever it printed a stop the run recorded, whatever the stop, 2 at its own
  `--timeout`, and 1 only when there was no recorded stop to print (no such
  run, or a run whose process ended without recording one).
  `list-sessions` shows the stage.
- **Close.** `close-session` and a relay in a terminal refuse while a
  dispatched run is live or left a run unsettled. `dispatch recover --session
  <lane-id>` settles it and never sends a signal: it waits for a relayed turn
  inside the run, then settles the relay's state too, and a turn recorded
  before its process, the run's or the relay's, is settled by you with
  `--settle <turn-id>` once no process carries its id. Only the live turn of
  your close go may close the lane: its marker, the run's record, and its
  chain of parent processes must all match. A close go's run that stops after
  its turn closed the lane is recovered as closed: the stop names the note,
  the history keeps it, and an answer to that lane is refused. `start-session`
  reusing a closed lane's id takes that lane's dispatch state first, so the new
  lane inherits no builder conversation, and it won't open the id of a lane
  start whose builder hasn't opened its lane: only that run's live turn does.
  The note's `## Review` gains a `Go:` line for each go, naming its run; a lane
  never dispatched gets none.
- **Founder-only steps** stay yours: the builder prepares the exact command and
  stops; you run it with `!` and say so in your next answer. A headless turn may
  have no browser connection.
- **Platforms.** macOS only, with Claude Code 2.1.330 or later; a relay run in
  a terminal keeps its launch and its 2.1.318 minimum. An install that never
  dispatches sees no change.

## Session Brief (opt-in)

`vibecompass brief` picks the architecture docs, decisions, and session notes a
task should start from, and packs them into a short markdown brief with a
`complete`, `partial`, `incomplete`, or `no-match` status and a list of
follow-up reads. It runs locally and deterministically: no network, no model,
no account. A decision always appears together with any later decision whose
own text explicitly declares that it replaces or amends it, and the brief never
claims that a decision governs your task. It cannot spot a replacement that is
only implied, so read the follow-up list too. When the task's distinctive words
match nothing in memory, the status is `no-match`, with at most four nearby
reads that share the task's other words. If decision lineage cannot be read
from a file, the brief shows no decisions or docs: it is `incomplete` and lists
that file, the overview, and the decision index to read first.

The brief in a session lane is an experiment you turn on:

```yaml
# .compass/project.yaml
brief:
  enabled: true
```

With it on, `start-session` and `continue-session` write
`sessions/active/<lane-id>/brief.md`, and your AI tool reads it before
planning. Without it, nothing changes, and
`vibecompass brief --session <lane-id> --write` still briefs one lane on
request. `brief.exclude` lists files no brief may read.

The brief is opt-in because of the project's own evaluation, which did not
fully follow its protocol. Agents with a brief found about as much of the
relevant memory as agents without one, and made none of the specific false
authority claims the evaluation checked for. But they missed nine facts the
others found, in one case after the brief left out the key document. A second
evaluation, after retrieval fixes, stopped at a protocol deviation before any
grading, so turning the brief on by default still waits for a conforming one.
Treat a brief as a starting point, not the whole answer.

## Hosted Sync

Use hosted sync when you want browser review, team workflows, or hosted
docs-review proposals. The quickest path signs you in from the terminal and
keeps the token in your OS keychain (or a private per-user file), so it works
in every new terminal and in agents launched from a desktop app:

```bash
npx -y @vibecompass/vibecompass@latest login --root .compass
# opens vibecompass.dev, you confirm a short code and pick the project,
# the token is stored locally, and the hosted binding is written to project.yaml

npx -y @vibecompass/vibecompass@latest push --root .compass
```

Advanced (CI, scripts, a machine without a browser, or a hosted-only demote):
bind the root with a dashboard-created token, pasted at the hidden prompt or
piped in. On a terminal, pressing Enter at that prompt starts the browser
sign-in instead:

```bash
npx -y @vibecompass/vibecompass@latest connect-hosted \
  --root .compass \
  --sync-api-url https://vibecompass.dev \
  --sync-project-id vc_proj_example \
  --sync-credential-env-var VIBECOMPASS_SYNC_TOKEN
# "Paste the sync token from the dashboard (input hidden)"

# non-interactive:
printf '%s' "$TOKEN" | npx -y @vibecompass/vibecompass@latest connect-hosted --root .compass \
  --sync-api-url https://vibecompass.dev --sync-project-id vc_proj_example \
  --sync-credential-env-var VIBECOMPASS_SYNC_TOKEN --token-stdin
```

After `close-session`, run `push` again when a connected local-primary root
changed canonical project-memory files and the hosted dashboard should catch
up. Hosted-only projects do not use a local authoritative push; update or
refresh them through the hosted dashboard/proposal flow.

`push` prints a `Note: <code> (<path>): <message>` line for anything the
hosted dashboard could not build from your files, such as a file whose decision
links could not be read. The push itself succeeded; the note names the file so
you can check it.

#### Large pushes

`push` sends your whole root. A push of 4 MB or less goes as one request. A
larger one goes compressed, in parts of up to 4 MB, and the hosted app applies
it once all the parts have arrived. You don't have to do anything different.

- Limits: 25 MB compressed and 50 MB uncompressed for the whole push, 4 MB for
  any one document, and 5,000 documents.
- Messages tell three cases apart: `Push refused before upload` (nothing was
  sent), `Push refused` (the hosted memory didn't change), and `The push's
  outcome is unknown` (run `vibecompass status`, or push again; a push that
  already applied answers `already current`).
- `push` records a push locally only when the hosted app's answer names the
  run and the hosted revision. An answer that's cut off or malformed, a
  connection that drops after the push was sent, or an answer after a lost
  reply that doesn't say what happened to that upload, leaves the outcome
  unknown and records nothing. If the app can't be reached at all, nothing was
  sent.
- A refused push shows what the hosted app recorded: the reason, the path,
  the hosted head and the run when you need to pull first, every schema issue
  it kept, and a count of any it didn't.
- A push never follows a redirect. If your `sync.api_url` redirects, set it to
  the final address.
- Against a hosted app that predates large pushes, a push of up to 5 MB goes
  as one request, the way it always did, and that app's host may still refuse
  it (Vercel refuses a request over 4.5 MB); above 5 MB, `push` says the hosted
  app needs an update.
- If the hosted app reports more than 1,000 notes, or shortens a long one,
  `push` fetches the rest after the push succeeds. If it can't, it says how
  many are missing and names the run that stores them; the push itself still
  succeeded.

### Secret check before push

Before `push` uploads anything, it checks every canonical document it is about
to send (`project.yaml`, architecture docs, decisions, and finalized session
notes) for common key formats: private keys, provider tokens with a known
prefix (GitHub, GitLab, Slack, Stripe, Supabase, npm, AWS, Google, and `sk-`
model-provider keys), JSON Web Tokens, passwords in URLs, and values assigned
to a key whose name ends in a word such as `secret`, `token`, `password`, or
`api_key`. By default a match stops the push: nothing is uploaded, and the push
prints each match's path, line, and rule, never the matched text:

```text
Error: Secret check: 1 possible secret in 1 document, so nothing was pushed.
- sessions/2026-11-03-2-deploy.md:14 token-github
Next: remove each value from its document (rotate a real key: it may also be in the root's Git history), or, if a match is not a secret, allow it with: vibecompass secret-check --allow <path>:<line> --reason "<why>". ...
```

A real key belongs out of project memory: remove it from the document and
rotate it. When a match is not a secret, such as a sample key in a doc or an
example password in a local database URL, record it as allowed:

```bash
npx -y @vibecompass/vibecompass@latest secret-check --root .compass
npx -y @vibecompass/vibecompass@latest secret-check --root .compass --allow architecture/overview/setup.md:42 --reason "example local database URL"
```

The record goes in `secret-check-allow.yaml` at the root of the memory root:
the path, the rule, and a fingerprint (a hash of the match, never the match),
with your reason. Commit it with the root. It covers that match in that
document, wherever the line moves; an edited match or a moved document needs a
new record. When a line holds two matches, `--allow` lists each one's column
and fingerprint, and `--fingerprint` picks one. Allow only text that is not a
secret: a hash of a short value can be guessed back.

`project.yaml` `metadata.workflow.secret_check` sets what push does on a match:
`block` (the default) refuses, `warn` reports the matches and uploads anyway,
and `off` skips the check. `promote-hosted` starts with a push, so it is
checked and reported the same way, and a refusal stops it before the mode
changes. `close-session` runs the check over the whole root after it writes the
note and only warns, so you can fix a pasted key before you commit or push.
`secret-check --json` prints every match with its column, fingerprint, and
whether a record allows it. No message from the check repeats a matched value,
the setting's value, text from `secret-check-allow.yaml`, or an argument it
refuses: it names the setting, the record by number, or the line instead.

The check is best effort: it recognizes formats and can't prove a document
holds no secret. It reads only what push sends, not lane scratch (`wip.md`,
`handoff.md`, `brief.md`), the READMEs, `context.md`, or files outside the
root, and not your Git history, where a removed key stays in the commits that
held it. Text you pull from the hosted project is checked at your next push;
it was already stored there.

### Where the token lives

Hosted commands look for the token in this order:

1. the environment variable named in `project.yaml` (`VIBECOMPASS_SYNC_TOKEN`
   by default) — a per-shell override for CI and scripts;
2. the local credential store, keyed by hosted URL + project id: the OS
   keychain when available (macOS Keychain, Linux `secret-tool`), otherwise
   `~/.config/vibecompass/credentials.json` (`0600`; `%APPDATA%\vibecompass`
   on Windows; `VIBECOMPASS_CONFIG_DIR` overrides the location).

On macOS, the keychain helper and the program that opens the sign-in link are
`/usr/bin/security` and `/usr/bin/open`, never looked up through PATH, so a
program placed earlier on PATH can't run in their place or receive the token;
if `/usr/bin/open` can't start, `login` prints the link for you to paste. On
Linux, `secret-tool` and `xdg-open` are still found through PATH, and Windows
starts no keychain helper and opens the link as before.

The token value is never written to `project.yaml`, `state/`, or any file in
your repo. Manage stored tokens with:

```bash
npx -y @vibecompass/vibecompass@latest sync-credential list --root .compass
npx -y @vibecompass/vibecompass@latest sync-credential set --root .compass    # hidden prompt, --token-stdin, or --from-env
npx -y @vibecompass/vibecompass@latest sync-credential remove --root .compass
```

`vibecompass status` shows which source is in use (never the value). Lost a
token? Run `login` again, or create a new one on the dashboard under Setup ->
Hosted sync and revoke the old one there.

### Multiple environments

One project can have named sync targets (for example a local dev server and
production) so you never have to rebind:

```bash
# add targets once — the first one becomes the default
npx -y @vibecompass/vibecompass@latest connect-hosted --root .compass --target dev \
  --sync-api-url http://localhost:3000 --sync-project-id vc_proj_dev \
  --sync-credential-env-var VIBECOMPASS_SYNC_TOKEN
npx -y @vibecompass/vibecompass@latest connect-hosted --root .compass --target prod \
  --sync-api-url https://vibecompass.dev --sync-project-id vc_proj_prod \
  --sync-credential-env-var VIBECOMPASS_SYNC_TOKEN_PROD

# then pick per command, or switch the default
npx -y @vibecompass/vibecompass@latest push --root .compass --sync-target prod
npx -y @vibecompass/vibecompass@latest sync-target prod --root .compass
```

Tip: if you already have a single (flat) binding, add it as your first named
target using the same URL and project id — its sync history carries over.

See https://vibecompass.dev/developers for the full local-primary workflow.

## JavaScript API

```js
import {
  initializeProjectMemory,
  getProjectStatus,
  scanProjectMemory,
  loadProjectReadModel,
  getProjectContext,
  getDecisionLineage,
  buildSessionBrief,
  renderBrief,
  readBriefSettingsForRoot,
  detectChangelogShapedLines,
  ARCHITECTURE_DOC_SOFT_SIZE_LIMIT_BYTES,
} from "@vibecompass/vibecompass";
```

Use the JavaScript API when building tools that need to inspect or manage a
local VibeCompass project-memory root.

`detectChangelogShapedLines(body)` takes architecture-doc body text (frontmatter
already stripped) and returns the changelog-shaped lines it matched — the same
advisory detector the scanner and `docs-review --apply-output` use, shared
so external validators (for example the hosted proposal parser) stay in parity.
`ARCHITECTURE_DOC_SOFT_SIZE_LIMIT_BYTES` is the byte-valued soft size budget
(12000) both docs-review apply warnings and the docs-update size advisory read.

`loadProjectReadModel(root)` also returns `decision_lineage`: evidence-typed
relations between documents and decisions. Architecture docs `cites`
decisions; session notes `references` them and `made` the ones listed under
"Decisions made". Decision entries declare `supersedes`, `amends`, or
`preserves` only from their own wording, with an extent and scope; anything
the parser cannot certify is `unknown`. Every relation carries its source
path, section, line, and content hashes. `getDecisionLineage(readModel, id)`
returns one decision's incoming and outgoing lineage and its declared
successors, followed transitively. Nothing is ever reported as "governs" or
"currently valid". If the parser throws on any file, `decision_lineage.status`
is `unavailable`, with the file in `unavailable_sources` and null relations
and counts, never empty ones; the rest of the read model still loads, and
`getProjectContext` reports the lineage status. Architecture components also
carry `retrieval_guidance` and `retrieval_scope` when their docs define them;
their sections are read fence-aware, so a heading inside a code example never
replaces a real section.

`buildSessionBrief({ rootDir, task, files, featureSlugs, claims, laneId, budget })`
is the read-only engine behind `vibecompass brief`: it returns the selection
result (status, packed units, omitted units, follow-up reads, gaps, and the
estimated size), and `renderBrief(result)` turns it into markdown. It never
writes to the root, and it never reads a path the root's `project.yaml`
`brief.exclude` names.

`readBriefSettingsForRoot(rootDir)` reads the root's `project.yaml` `brief:`
settings with the same parser the brief and lifecycle generation use. It
returns `{ enabled, enabledDeclared, exclude, problems, repos }`: `enabled` is
true only when `brief.enabled` is the boolean `true`, and any entry in
`problems` (an unreadable `project.yaml`, an unknown field, a malformed
`exclude`) means the brief fails closed and reads no canonical document.
`repos` is the root's `repos:` list. The MCP server reads it to decide whether
to offer `get_brief`.

## More Documentation

- Developer guide: https://vibecompass.dev/developers
- CLI reference: https://vibecompass.dev/developers/cli
- Session protocol: https://vibecompass.dev/developers/protocol
- Concepts: https://vibecompass.dev/developers/concepts
