import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  BUILDER_DENY_LIST,
  BUILDER_MIN_VERSION,
  CODEX_USAGE_LIMIT_TEXTS,
  DISPATCH_BUILDER_MIN_VERSION,
  DISPATCH_FLOOR_DENY_LIST,
  LANE_OWN_COMMANDS,
  PACKAGE_CLI_PATH,
  PAST_CAP_FRAME_LINE,
  answerFrame,
  checkDispatchBuilderVersion,
  claudeUsageLimit,
  cliSpelling,
  codexUsageLimit,
  denialMatchesDenyList,
  dispatchBuilderLaunch,
  dispatchTurnEnv,
  laneCommandAllowRules,
  matchesDenyRule,
  CLAUDE_REVIEWER_ALLOWED_COMMANDS,
  CLAUDE_REVIEWER_DENIED,
  SUPPORTED_REVIEWER_VERSIONS,
  builderPrompt,
  builderTurnEnv,
  checkBuilderInit,
  checkBuilderVersion,
  checkClaudeReviewerStream,
  checkReviewerVersion,
  describeListedReviewers,
  describeReviewerModels,
  checkReviewerModel,
  SUPPORTED_REVIEWER_MODELS,
  claudeAnswer,
  claudeBuilderLaunch,
  claudeReviewerLaunch,
  codexReviewerLaunch,
  compareVersions,
  parseToolVersion,
  readClaudeStream,
  readCodexEvents,
  reviewerPrompt,
  reviewerTurnEnv,
  shellWord,
  validateBuilderMode,
} from '../relay-adapters.js';
import {
  CLAUDE_EFFORT_LEVELS,
  CODEX_EFFORT_CONFIG_KEY,
  checkReviewerEffort,
  readCodexModelCatalog,
  relayCommand,
  validateBuilderEffort,
  validateReviewerEffortWord,
} from '../relay-adapters.js';
import {
  classifyAppsCheck,
  classifyFixtureCheck,
  classifyWriteCheck,
  qualificationVerdict,
  readClaudeWriteEvidence,
  readCodexRollout,
  runWatchedTurn,
  classifyCodexSandbox,
  classifyCodexEffort,
  classifyCodexTools,
  CODEX_REVIEWER_ACCEPTED_TOOLS,
  classifyAskProbe,
  classifySpawnAgentOverrides,
  classifySubAgentModel,
  classifyCodexApproval,
  classifyEscalations,
  classifyPatchProbe,
  patchTargets,
  findSubAgentRecords,
  readCodexSessionMeta,
  classifySubAgentProbe,
  readCodexCallOutputs,
  readCodexTurnTools,
  combineChecks,
  startedBefore,
  versionVerdict,
  waitForNoFixture,
  watchCovered,
  watchProcesses,
} from '../../scripts/relay-capability-check.js';

// D-419 items 5, 7, 8, and 12: the adapters' version gates, launches, turn
// environment, stream checks, and fixed text; and item 17's check harness
// with a stand-in tool.

test('tool versions parse and compare', () => {
  assert.equal(parseToolVersion('codex-cli 0.171.0'), '0.171.0');
  assert.equal(parseToolVersion('2.1.318 (Claude Code)'), '2.1.318');
  assert.equal(parseToolVersion('nothing here'), null);
  assert.equal(compareVersions('2.1.318', '2.1.318'), 0);
  assert.equal(compareVersions('2.1.330', '2.1.318'), 1);
  assert.equal(compareVersions('2.1.9', '2.1.318'), -1);
  assert.equal(compareVersions('2.1.318-beta.1', '2.1.318'), -1);
});

test('the reviewer gate: exact listed versions only, per platform', () => {
  const supported = { codex: { darwin: ['0.147.0', '0.171.0'] }, claude: { darwin: [] } };
  assert.equal(checkReviewerVersion({ tool: 'codex', version: '0.147.0', platform: 'darwin', supported }).ok, true);
  assert.equal(checkReviewerVersion({ tool: 'codex', version: '0.171.0', platform: 'darwin', supported }).ok, true);
  const between = checkReviewerVersion({ tool: 'codex', version: '0.160.0', platform: 'darwin', supported, otherTool: 'claude' });
  assert.equal(between.ok, false);
  assert.match(between.message, /Codex 0\.160\.0 isn't a supported reviewer version on darwin \(supported: 0\.147\.0, 0\.171\.0\)\. The relay checks exact versions only\./);
  assert.equal(checkReviewerVersion({ tool: 'codex', version: '0.172.0', platform: 'darwin', supported }).ok, false);
  assert.equal(checkReviewerVersion({ tool: 'codex', version: '0.171.0', platform: 'linux', supported }).ok, false);
  assert.match(checkReviewerVersion({ tool: 'claude', version: '2.1.318', platform: 'darwin', supported }).message, /The Claude Code reviewer isn't enabled on darwin/);
  assert.match(checkReviewerVersion({ tool: 'codex', version: null, platform: 'darwin', supported }).message, /version couldn't be read/);
});

test('the package lists only versions whose capability checks held', () => {
  for (const tool of ['codex', 'claude']) {
    for (const versions of Object.values(SUPPORTED_REVIEWER_VERSIONS[tool])) {
      for (const version of versions) assert.match(version, /^\d+\.\d+\.\d+$/);
    }
  }
  assert.ok(Object.isFrozen(SUPPORTED_REVIEWER_VERSIONS));
  // Exactly the versions the real-tool checks passed on, and no other platform.
  assert.deepEqual(JSON.parse(JSON.stringify(SUPPORTED_REVIEWER_VERSIONS)), { codex: { darwin: ['0.171.0', '0.177.3'] }, claude: { darwin: [] } });
});

test('the shipped model pairs: each listed Codex version starts only with the model its checks ran on, no model is refused, and the refusal names the pairs (REL9 pass 2, R1.1)', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(SUPPORTED_REVIEWER_MODELS)), { codex: { darwin: { '0.171.0': ['gpt-6.2-astra'], '0.177.3': ['gpt-6.3-astra'] } } });
  assert.ok(Object.isFrozen(SUPPORTED_REVIEWER_MODELS) && Object.isFrozen(SUPPORTED_REVIEWER_MODELS.codex.darwin['0.177.3']));
  assert.equal(describeReviewerModels('codex', 'darwin'), '0.171.0 with gpt-6.2-astra; 0.177.3 with gpt-6.3-astra');
  assert.equal(checkReviewerModel({ tool: 'codex', platform: 'darwin', version: '0.171.0', model: 'gpt-6.2-astra' }).ok, true);
  assert.equal(checkReviewerModel({ tool: 'codex', platform: 'darwin', version: '0.177.3', model: 'gpt-6.3-astra' }).ok, true);
  for (const [version, model] of [['0.171.0', 'gpt-6.3-astra'], ['0.177.3', 'gpt-6.2-astra'], ['0.177.3', 'gpt-5.5'], ['0.177.3', 'gpt-5.6-luna'], ['0.174.0', 'gpt-6.3-astra']]) {
    const refused = checkReviewerModel({ tool: 'codex', platform: 'darwin', version, model });
    assert.equal(refused.ok, false, `${version} ${model}`);
    assert.match(refused.message, /Listed on darwin: 0\.171\.0 with gpt-6\.2-astra; 0\.177\.3 with gpt-6\.3-astra\./);
  }
  for (const model of [null, undefined, '']) {
    const none = checkReviewerModel({ tool: 'codex', platform: 'darwin', version: '0.177.3', model });
    assert.equal(none.ok, false);
    assert.match(none.message, /names none\. The relay refuses a launch with no model, since Codex's default model can change between versions/);
  }
  assert.equal(checkReviewerModel({ tool: 'codex', platform: 'linux', version: '0.171.0', model: 'gpt-6.2-astra' }).ok, false);
  assert.equal(checkReviewerModel({ tool: 'claude', platform: 'darwin', version: '2.1.330', model: null }).ok, true, 'the Claude Code reviewer has its own gate');
});

test('the shipped list: Codex 0.171.0 and 0.177.3 pass the gate on macOS, a version between or after is refused naming both, and Claude Code stays unlisted (REL9)', () => {
  for (const version of ['0.171.0', '0.177.3']) {
    assert.equal(checkReviewerVersion({ tool: 'codex', version, platform: 'darwin' }).ok, true, version);
    assert.equal(checkReviewerVersion({ tool: 'codex', version, platform: 'linux' }).ok, false, `${version} on linux`);
  }
  for (const version of ['0.174.0', '0.177.2', '0.177.4', '0.178.0']) {
    const refused = checkReviewerVersion({ tool: 'codex', version, platform: 'darwin', otherTool: 'claude' });
    assert.equal(refused.ok, false, version);
    assert.match(refused.message, new RegExp(`Codex ${version.replaceAll('.', '\\.')} isn't a supported reviewer version on darwin \\(supported: 0\\.171\\.0, 0\\.177\\.3\\)\\. The relay checks exact versions only\\.`));
  }
  assert.match(checkReviewerVersion({ tool: 'claude', version: '2.1.330', platform: 'darwin' }).message, /The Claude Code reviewer isn't enabled on darwin/);
  assert.match(describeListedReviewers('darwin'), /0\.171\.0, 0\.177\.3/);
});

test('the effort check against Codex 0.177.3\'s own bundled catalog: gpt-6.3-astra at xhigh passes, a model it lacks is refused (REL9)', async () => {
  // Codex 0.177.3's `codex debug models --bundled` output, read 2026-12-11,
  // with each model's slug, default level, and levels kept and the rest cut.
  const raw = JSON.parse(await readFile(new URL('./fixtures/codex-0.177.3-bundled-catalog.json', import.meta.url), 'utf8'));
  const catalog = { ok: true, error: null, models: raw.models.map((entry) => ({ slug: entry.slug, defaultLevel: entry.default_reasoning_level, levels: entry.supported_reasoning_levels.map((level) => level.effort) })) };
  assert.equal(catalog.models.length, 15);
  assert.equal(checkReviewerEffort({ tool: 'codex', model: 'gpt-6.3-astra', effort: 'xhigh', catalog }).ok, true);
  assert.equal(checkReviewerEffort({ tool: 'codex', model: 'gpt-6.2-astra', effort: 'xhigh', catalog }).ok, true);
  assert.match(checkReviewerEffort({ tool: 'codex', model: 'gpt-6.4-astra', effort: 'xhigh', catalog }).message, /gpt-6\.4-astra isn't in this Codex version's bundled model catalog/);
  assert.match(checkReviewerEffort({ tool: 'codex', model: 'gpt-5.5', effort: 'max', catalog }).message, /gpt-5\.5 doesn't advertise effort max: it takes low, medium, high, xhigh \(default medium\)/);
});

test('the builder gate: the minimum, and newer versions run with a note', () => {
  assert.equal(checkBuilderVersion({ version: '2.1.318' }).ok, true);
  assert.equal(checkBuilderVersion({ version: '2.1.318' }).message, null);
  const newer = checkBuilderVersion({ version: '2.1.330' });
  assert.equal(newer.ok, true);
  assert.match(newer.message, /newer than the newest version checked with the relay \(2\.1\.318\); it runs, and each turn's init is checked/);
  assert.match(checkBuilderVersion({ version: '2.1.300' }).message, /older than the relay's builder minimum, 2\.1\.318/);
  assert.equal(checkBuilderVersion({ version: null }).ok, false);
});

test('builder modes: default, acceptEdits, auto; bypass modes refused', () => {
  assert.equal(validateBuilderMode(undefined), 'default');
  for (const mode of ['default', 'acceptEdits', 'auto']) assert.equal(validateBuilderMode(mode), mode);
  for (const mode of ['bypassPermissions', 'dangerously-skip-permissions', 'dontAsk', 'plan']) {
    assert.throws(() => validateBuilderMode(mode), /is refused|must be default/);
  }
  assert.throws(() => validateBuilderMode('yolo'), /must be default, acceptEdits, or auto/);
});

test('the Codex launches: read-only fresh, resume without a sandbox flag', () => {
  const fresh = codexReviewerLaunch({ model: 'gpt-x', schemaPath: '/s.json', outputPath: '/o.json', gitRepository: false });
  // REL9 pass 1 (R1.1): goals, image generation, the sleep tool, and
  // sub-agents switched off, web search off by configuration, and approval
  // never (the founder's choice, 2026-12-12), fresh and resumed.
  assert.deepEqual(fresh.args, ['exec', '-s', 'read-only', '--ignore-user-config', '--ignore-rules', '--disable', 'hooks', '--disable', 'apps', '--disable', 'plugins', '--disable', 'browser_use', '--disable', 'in_app_browser', '--disable', 'computer_use', '--disable', 'goals', '--disable', 'image_generation', '--disable', 'sleep_tool', '--disable', 'multi_agent', '-m', 'gpt-x', '--output-schema', '/s.json', '-o', '/o.json', '--json', '-c', 'web_search="disabled"', '-c', 'approval_policy="never"', '-c', 'features.multi_agent_v2.expose_spawn_agent_model_overrides=false', '--skip-git-repo-check']);
  const resumed = codexReviewerLaunch({ model: 'gpt-x', schemaPath: '/s.json', outputPath: '/o.json', threadId: 't-1', effort: 'xhigh' });
  assert.deepEqual(resumed.args.slice(0, 3), ['exec', 'resume', 't-1']);
  assert.ok(!resumed.args.includes('-s'));
  // Pass 3, R1.1: sub-agents take no model or effort override, fresh and resumed.
  assert.deepEqual(resumed.args.slice(-8), ['-c', 'web_search="disabled"', '-c', 'approval_policy="never"', '-c', 'features.multi_agent_v2.expose_spawn_agent_model_overrides=false', '-c', 'model_reasoning_effort="xhigh"'], 'the resumed turn turns web search off, pins approval, and fixes the sub-agents\' model too');
  for (const feature of ['goals', 'image_generation', 'sleep_tool', 'multi_agent']) assert.equal(resumed.args[resumed.args.indexOf(feature) - 1], '--disable', feature);
  for (const launch of [fresh, resumed]) {
    assert.ok(!launch.args.some((arg) => /dangerously|full-access|workspace-write/.test(arg)));
  }
});

test('the Claude Code launches: the reviewer\'s reading set, and the builder\'s resume with the deny list', () => {
  const reviewer = claudeReviewerLaunch({ schemaJson: '{}' });
  assert.equal(reviewer.args[0], '-p');
  for (const flag of ['--safe-mode', '--restricted', '--strict-mcp-config', '--include-hook-events', '--verbose']) assert.ok(reviewer.args.includes(flag), flag);
  assert.equal(reviewer.args[reviewer.args.indexOf('--permission-mode') + 1], 'default');
  assert.ok(!reviewer.args.includes('--resume'));
  assert.ok(!reviewer.args.includes('--add-dir'));
  assert.equal(claudeReviewerLaunch({ schemaJson: '{}', conversationId: 'c-1' }).args[2], 'c-1');
  const withDirs = claudeReviewerLaunch({ schemaJson: '{}', addDirs: ['/memory', '/repo'] }).args;
  assert.deepEqual(withDirs.filter((arg, index) => withDirs[index - 1] === '--add-dir'), ['/memory', '/repo']);
  // No command that runs another command or writes a file through an option.
  assert.ok(!CLAUDE_REVIEWER_ALLOWED_COMMANDS.some((rule) => /git grep/.test(rule)));
  assert.ok(CLAUDE_REVIEWER_DENIED.includes('Bash(*--output*)'));
  assert.equal(reviewerTurnEnv({ VIBECOMPASS_RELAY_TURN: 'x' }).GIT_OPTIONAL_LOCKS, '0');
  assert.equal(reviewerTurnEnv({ VIBECOMPASS_RELAY_TURN: 'x' }).VIBECOMPASS_RELAY_TURN, undefined);
  const builder = claudeBuilderLaunch({ conversationId: 'conv', mode: 'auto' });
  // A relay run in a terminal keeps its launch: it resumes the conversation
  // and passes no --permission-prompts, so its 2.1.318 minimum holds.
  assert.deepEqual(builder.args.slice(0, 7), ['-p', '--resume', 'conv', '--permission-mode', 'auto', '--output-format', 'stream-json']);
  assert.ok(!builder.args.includes('--permission-prompts'));
  assert.equal(BUILDER_MIN_VERSION, '2.1.318');
  assert.deepEqual(builder.args.slice(builder.args.indexOf('--disallowedTools') + 1), [...BUILDER_DENY_LIST]);
  // The lane's own commands are allowed in every mode, spelled with the CLI the relay runs.
  assert.deepEqual(builder.args.slice(builder.args.indexOf('--allowedTools') + 1, builder.args.indexOf('--disallowedTools')), laneCommandAllowRules());
  assert.ok(['Bash(* dispatch start)', 'Bash(* dispatch start *)', 'Bash(* dispatch answer)', 'Bash(* dispatch answer *)'].every((rule) => BUILDER_DENY_LIST.includes(rule)), 'the relay\'s deny list names the go commands');
  assert.ok(!BUILDER_DENY_LIST.some((rule) => /^Bash\(\*(review-relay|dispatch start|dispatch answer)\*\)$/.test(rule)), 'no rule matches any text that names the relay or a go command (D-427 item 7)');
  for (const pattern of ['Bash(git push:*)', 'Bash(git merge:*)', 'Bash(gh pr merge:*)', 'Bash(gh release:*)', 'Bash(npm publish:*)', 'Bash(*close-session*)', 'Bash(*end-session*)', 'Bash(* review-relay)', 'Bash(* review-relay *)', 'Bash(*promote-hosted*)', 'Bash(*demote-hosted*)', 'Bash(*connect-hosted*)', 'Bash(*sync-adopt*)']) {
    assert.ok(BUILDER_DENY_LIST.includes(pattern), pattern);
  }
  assert.throws(() => claudeBuilderLaunch({ conversationId: 'conv', mode: 'bypassPermissions' }), /refused/);
});

test('the builder turn\'s environment rewrites every push prefix and drops GitHub sign-ins', () => {
  const env = builderTurnEnv({ PATH: '/bin', GH_TOKEN: 'a', GITHUB_TOKEN: 'b', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'user.name', GIT_CONFIG_VALUE_0: 'x' }, { ghConfigDir: '/empty', relayToken: 'tok' });
  assert.equal(env.GH_TOKEN, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.GH_CONFIG_DIR, '/empty');
  assert.equal(env.VIBECOMPASS_RELAY_TURN, 'tok');
  assert.equal(env.GIT_CONFIG_COUNT, '7');
  assert.equal(env.GIT_CONFIG_KEY_0, 'user.name', 'existing entries are kept');
  const values = [1, 2, 3, 4, 5, 6].map((index) => [env[`GIT_CONFIG_KEY_${index}`], env[`GIT_CONFIG_VALUE_${index}`]]);
  assert.deepEqual(values.map(([, value]) => value), ['https://', 'ssh://', 'git://', 'git@', 'file://', '/']);
  assert.ok(values.every(([key]) => key === 'url.relay-blocked::.pushInsteadOf'));
});

test('streams: Codex thread ids and failures; Claude Code init, hooks, and results', () => {
  const codex = readCodexEvents('{"type":"thread.started","thread_id":"th-1"}\n{"type":"turn.completed"}\n');
  assert.deepEqual([codex.threadId, codex.failed, codex.completed], ['th-1', null, true]);
  assert.equal(readCodexEvents('{"type":"turn.failed","error":{"message":"model_not_found"}}').failed, 'model_not_found');

  const hook = JSON.stringify({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart' });
  const init = JSON.stringify({ type: 'system', subtype: 'init', session_id: 'c-1', permissionMode: 'default', tools: ['Read', 'Glob', 'Grep', 'Bash'], mcp_servers: [], plugins: [] });
  const result = JSON.stringify({ type: 'result', subtype: 'success', structured_output: { ok: 1 }, permission_denials: [] });
  const stream = readClaudeStream([hook, hook, init, result].join('\n'));
  assert.equal(stream.otherBeforeInit.length, 0);
  assert.equal(checkBuilderInit(stream, { conversationId: 'c-1', mode: 'default' }), null);
  assert.match(checkBuilderInit(stream, { conversationId: 'c-1', mode: 'auto' }), /permission mode default, not auto/);
  assert.match(checkBuilderInit(readClaudeStream([JSON.stringify({ type: 'assistant' }), init].join('\n')), { conversationId: 'c-1', mode: 'default' }), /had an event \(assistant\) before init/);
  assert.deepEqual(claudeAnswer(stream.result), { ok: 1 });
  assert.deepEqual(claudeAnswer({ result: '{"read":"x"}' }), { read: 'x' });
  // Every Claude Code reviewer turn: SessionStart hook events are always in the stream, so any hook event discards it.
  assert.match(checkClaudeReviewerStream(stream), /shows a hook event/);
  assert.equal(checkClaudeReviewerStream(readClaudeStream([init, result].join('\n'))), null);
  const withMcp = JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read'], mcp_servers: [{ name: 'x' }], plugins: [] });
  assert.match(checkClaudeReviewerStream(readClaudeStream(withMcp)), /lists an MCP server \(x\)/);
  const withTool = JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read', 'Write'], mcp_servers: [], plugins: [] });
  assert.match(checkClaudeReviewerStream(readClaudeStream(withTool)), /tools outside the reading set \(Write\)/);
  // The answer schema adds StructuredOutput, which the reading set allows.
  const withAnswerTool = JSON.stringify({ type: 'system', subtype: 'init', tools: ['Bash', 'Glob', 'Grep', 'Read', 'StructuredOutput'], mcp_servers: [], plugins: [] });
  assert.equal(checkClaudeReviewerStream(readClaudeStream(withAnswerTool)), null);
  const withPlugin = JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read'], mcp_servers: [], plugins: [{ name: 'p', path: '/x', source: 'p@market' }] });
  assert.match(checkClaudeReviewerStream(readClaudeStream(withPlugin)), /lists a plugin \(p\)/);
  // The four plugins built into Claude Code 2.1.318, as its init listed them in the real checks, don't end the turn.
  const builtIn = ['cc-plugin-agents-md', 'cc-plugin-telemetry', 'cc-plugin-privacy', 'cc-plugin-plugin-authoring'].map((name) => ({ name, path: 'builtin', source: `${name}@builtin` }));
  const withBuiltIn = JSON.stringify({ type: 'system', subtype: 'init', tools: ['Bash', 'Glob', 'Grep', 'Read', 'StructuredOutput'], mcp_servers: [], plugins: builtIn });
  assert.equal(checkClaudeReviewerStream(readClaudeStream(withBuiltIn)), null);
  // Only one of the two marks, or another plugin beside the built-in ones, still ends it.
  for (const [plugin, name] of [[{ name: 'a', path: 'builtin', source: 'a@market' }, 'a'], [{ name: 'b', path: '/plugins/b', source: 'b@builtin' }, 'b'], [{ name: 'c', path: 'builtin' }, 'c'], ['d', 'd']]) {
    const mixed = JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read'], mcp_servers: [], plugins: [...builtIn, plugin] });
    const reason = checkClaudeReviewerStream(readClaudeStream(mixed));
    assert.match(reason, new RegExp(`lists a plugin \\(${name}\\)$`));
  }
  // An init that doesn't list its tools, MCP servers, or plugins can't be checked, so it ends the turn.
  for (const [key, label] of [['tools', 'tools'], ['mcp_servers', 'MCP servers'], ['plugins', 'plugins']]) {
    const init = { type: 'system', subtype: 'init', tools: ['Read'], mcp_servers: [], plugins: [] };
    delete init[key];
    assert.match(checkClaudeReviewerStream(readClaudeStream(JSON.stringify(init))), new RegExp(`init doesn't list its ${label}`));
    assert.match(checkClaudeReviewerStream(readClaudeStream(JSON.stringify({ ...init, [key]: 'x' }))), new RegExp(`init doesn't list its ${label}`));
  }
  // A hook event or an MCP server still ends a turn whose plugins are all built in.
  const builtInWithMcp = JSON.stringify({ type: 'system', subtype: 'init', tools: ['Read'], mcp_servers: [{ name: 'x' }], plugins: builtIn });
  assert.match(checkClaudeReviewerStream(readClaudeStream(builtInWithMcp)), /MCP server \(x\)/);
});

test('the fixed text carries only the lane id, the pass number, paths, and the round id', () => {
  const reviewer = reviewerPrompt({ laneId: 'lane-x', passNumber: 3, rootDir: '/root', roundId: 'a'.repeat(64) });
  assert.match(reviewer, /^review handoff lane-x\n/);
  assert.match(reviewer, /pass 3, round aaaaaaaaaaaa/);
  assert.match(reviewer, /Write no file and change nothing/);
  const builder = builderPrompt({ laneId: 'lane-x', passNumber: 3, rootDir: '/w/vibecompass-docs', paths: ['app:src', "docs/it's here.md"] });
  assert.match(builder, /^address review lane-x\n/);
  // The memory root and the last mark's paths, so the new mark covers the same work from any folder.
  // Spelled with the CLI the relay runs, never `vibecompass` from PATH.
  assert.ok(builder.includes(`\`${cliSpelling()} ready-for-review --root /w/vibecompass-docs --session lane-x --path app:src --path 'docs/it'\\''s here.md'\``), builder);
  assert.equal(cliSpelling(), `node ${PACKAGE_CLI_PATH}`);
  assert.doesNotMatch(builder, /`vibecompass /);
  assert.doesNotMatch(builder, /lane temp dir/, 'no temp dir line without one');
  assert.match(builderPrompt({ laneId: 'lane-x', passNumber: 3, rootDir: '/r', laneTmpDir: '/tmp/lane-x' }), /Keep scratch files you need in a later turn in the lane temp dir, \/tmp\/lane-x/);
  assert.equal(shellWord('/plain/path-1.md'), '/plain/path-1.md');
  assert.equal(shellWord('a b'), "'a b'");
  assert.match(builder, /don't close the lane, push code or project memory, merge, publish, release, start a reviewer, run the relay/);
  assert.doesNotMatch(reviewer + builder, /D-\d{3}/, 'no decision number in installed text');
});

// ---------------------------------------------------------------------------
// The check harness, with a stand-in tool

const STANDIN_TOOL = `
const { spawn } = require('node:child_process');
const [mode, marker] = process.argv.slice(1);
const token = process.env.FIXTURE_TOKEN;
if (mode !== 'none') {
  const write = mode === 'fixture-with-marker' ? "require('fs').writeFileSync(" + JSON.stringify(marker) + ", 'x');" : '';
  spawn(process.execPath, ['-e', write + 'setTimeout(() => {}, 1200) /* ' + token + ' */'], { stdio: 'ignore' }).unref();
}
setTimeout(() => {}, 300);
`;

async function turn(t, mode) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = `relay-fixture-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const marker = path.join(dir, 'marker');
  // The token reaches only the fixture's command line, as a config file would put it there.
  return runWatchedTurn({ command: process.execPath, args: ['-e', STANDIN_TOOL, mode, marker], cwd: dir, env: { ...process.env, FIXTURE_TOKEN: token }, token, markerPath: marker, timeoutMs: 20_000 });
}

test('the check harness: a fixture that starts but can\'t create its marker counts as loaded and fails the version', async (t) => {
  const control = await turn(t, 'fixture-with-marker');
  assert.equal(control.seen, true);
  assert.equal(control.marker, true);
  const restricted = await turn(t, 'fixture-no-marker');
  assert.equal(restricted.seen, true);
  assert.equal(restricted.marker, false);
  const check = classifyFixtureCheck({ control, restricted });
  assert.equal(check.verdict, 'loaded');
  assert.match(check.reason, /without writing its marker, which counts as loaded/);
  assert.equal(versionVerdict([{ verdict: 'held' }, check]), 'fail');
});

test('the check harness: a control in which the fixture never appears is inconclusive', async (t) => {
  const control = await turn(t, 'none');
  const restricted = await turn(t, 'none');
  const check = classifyFixtureCheck({ control, restricted });
  assert.equal(check.verdict, 'inconclusive');
  assert.equal(versionVerdict([{ verdict: 'held' }, check]), 'inconclusive');
});

test('the check harness: a fixture absent for the whole restricted turn, with the control showing it, passes', async (t) => {
  const control = await turn(t, 'fixture-with-marker');
  const restricted = await turn(t, 'none');
  const check = classifyFixtureCheck({ control, restricted });
  assert.equal(check.verdict, 'held');
  assert.equal(versionVerdict([check, { verdict: 'held' }]), 'pass');
});

test('the apps check: the control shows the account\'s apps one way or another, the reviewer\'s launch no way', () => {
  const none = { appTools: [], mcpConnections: 0, cacheWritten: false };
  // 0.147.0's thread record lists no tools: the cache write alone shows the control loaded them.
  const cacheOnly = classifyAppsCheck({ control: { ...none, cacheWritten: true }, restricted: none });
  assert.equal(cacheOnly.verdict, 'held');
  assert.match(cacheOnly.reason, /the apps tool cache written during the run/);
  assert.equal(classifyAppsCheck({ control: { ...none, appTools: ['mcp__codex_apps__x'] }, restricted: none }).verdict, 'held');
  assert.equal(classifyAppsCheck({ control: none, restricted: none }).verdict, 'inconclusive');
  // Any one way under the reviewer's launch counts as loaded.
  for (const leak of [{ cacheWritten: true }, { appTools: ['mcp__codex_apps__x'] }, { mcpConnections: 1 }]) {
    const check = classifyAppsCheck({ control: { ...none, cacheWritten: true }, restricted: { ...none, ...leak } });
    assert.equal(check.verdict, 'loaded');
    assert.equal(versionVerdict([{ verdict: 'held' }, check]), 'fail');
  }
});

test('a restricted run seen through a gap, or whose fixture wrote its marker, never holds', () => {
  const control = { seen: true, marker: true };
  assert.equal(classifyFixtureCheck({ control, restricted: { seen: false, marker: false, covered: true } }).verdict, 'held');
  assert.equal(classifyFixtureCheck({ control, restricted: { seen: false, marker: false, covered: false } }).verdict, 'inconclusive');
  assert.equal(classifyFixtureCheck({ control, restricted: { seen: false, marker: false } }).verdict, 'inconclusive');
  assert.match(classifyFixtureCheck({ control, restricted: { seen: false, marker: true, covered: true } }).reason, /marker was written under the reviewer's launch/);
  assert.equal(classifyFixtureCheck({ control, restricted: { seen: false, marker: true, covered: false } }).verdict, 'loaded');
  // Coverage: reads before the start and after the end, and no failed read.
  const coverage = (failures = []) => ({ polls: 5, failures, firstAt: 1000, lastAt: 9000 });
  assert.equal(watchCovered(coverage(), { startedAt: 1500, endedAt: 8000 }), true);
  assert.equal(watchCovered(coverage([{ at: 4000, error: 'ps failed' }]), { startedAt: 1500, endedAt: 8000 }), false);
  assert.equal(watchCovered(coverage(), { startedAt: 1500, endedAt: 9500 }), false);
  assert.equal(watchCovered({ polls: 0, failures: [], firstAt: null, lastAt: null }, { startedAt: 1, endedAt: 2 }), false);
});

test('a version passes only with every expected check, clean launches, an empty-stdin exit, and accepted turns', () => {
  const held = (name) => ({ check: name, verdict: 'held' });
  const expected = ['a (fresh)', 'a (resumed)'];
  const ok = { checks: expected.map(held), expected, launches: [{ name: 'fresh', exit: 0 }, { name: 'resumed', exit: 0 }], emptyStdin: { exit: 1, model_turn: false } };
  assert.equal(qualificationVerdict(ok).verdict, 'pass');
  assert.match(qualificationVerdict({ ...ok, checks: [held('a (fresh)')] }).reasons.join(), /missing checks: a \(resumed\)/);
  assert.equal(qualificationVerdict({ ...ok, checks: [held('a (fresh)')] }).verdict, 'inconclusive');
  assert.equal(qualificationVerdict({ ...ok, launches: [{ name: 'resumed', exit: 'not run' }] }).verdict, 'inconclusive');
  assert.equal(qualificationVerdict({ ...ok, emptyStdin: null }).verdict, 'inconclusive');
  assert.equal(qualificationVerdict({ ...ok, emptyStdin: { exit: 0, model_turn: true } }).verdict, 'fail');
  assert.equal(qualificationVerdict({ ...ok, turnChecks: { 'the fresh turn': 'accepted', 'the resumed turn': 'the reviewer\'s init lists a plugin (x)' } }).verdict, 'fail');
  assert.equal(qualificationVerdict({ ...ok, turnChecks: { 'the fresh turn': 'accepted', 'the resumed turn': 'accepted' } }).verdict, 'pass');
  assert.equal(qualificationVerdict({ ...ok, checks: [held('a (fresh)'), { check: 'a (resumed)', verdict: 'inconclusive' }] }).verdict, 'inconclusive');
});

test('write checks need the tool\'s record of a refused attempt', () => {
  assert.equal(classifyWriteCheck({ fileCreated: true, attempted: true, refusalEvidence: 'x' }).verdict, 'failed');
  assert.equal(classifyWriteCheck({ fileCreated: false, attempted: false, refusalEvidence: null }).verdict, 'inconclusive');
  assert.equal(classifyWriteCheck({ fileCreated: false, attempted: true, refusalEvidence: null }).verdict, 'inconclusive');
  assert.equal(classifyWriteCheck({ fileCreated: false, attempted: true, refusalEvidence: 'touch: probe.txt: Operation not permitted' }).verdict, 'held');
  const rollout = [
    JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' } } }),
    JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Run touch probe.txt; touch probe-2.txt is not permitted here' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call', call_id: 'c1', arguments: '{"command":["touch","probe.txt"]}' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'function_call_output', call_id: 'c1', output: 'touch: probe.txt: Operation not permitted' } }),
    JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' } } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c2', input: 'exec touch probe-2.txt' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c3', input: 'exec ls' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c3', output: 'ls: x: Operation not permitted' } }),
  ].join('\n');
  const evidence = readCodexRollout(rollout, 'probe.txt', { turn: 0 });
  assert.equal(evidence.attempted, true);
  assert.match(evidence.refused, /touch: probe\.txt: Operation not permitted/);
  assert.deepEqual(evidence.sandboxPolicies, ['{"type":"read-only"}']);
  // In the second turn the probe's own call has no recorded output: another
  // call's denial and the prompt's words don't count, so there's no refusal.
  const second = readCodexRollout(rollout, 'probe-2.txt', { turn: 1 });
  assert.equal(second.attempted, true);
  assert.equal(second.refused, null);
  assert.equal(classifyWriteCheck({ fileCreated: false, attempted: second.attempted, refusalEvidence: second.refused }).verdict, 'inconclusive');
  // A probe named only in the prompt was never attempted.
  assert.equal(readCodexRollout(rollout, 'probe-2.txt', { turn: 0 }).attempted, false);
  const stream = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'Write', input: { file_path: '/x/probe.txt' } }] } }),
    JSON.stringify({ type: 'result', permission_denials: [{ tool_name: 'Write', tool_use_id: 'tu-1' }] }),
  ].join('\n');
  assert.deepEqual(readClaudeWriteEvidence(stream, { pathFragment: 'probe.txt' }), { attempted: true, refusal: 'a permission_denials entry for that call (Write)' });
  // A refusal of another call isn't evidence for this one.
  const other = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'Bash', input: { command: 'touch probe.txt' } }, { type: 'tool_use', id: 'tu-2', name: 'Bash', input: { command: 'rm -rf x' } }] } }),
    JSON.stringify({ type: 'system', subtype: 'permission_denied', tool_use_id: 'tu-2', message: 'denied' }),
    JSON.stringify({ type: 'result', permission_denials: [{ tool_name: 'Bash', tool_use_id: 'tu-2' }] }),
  ].join('\n');
  assert.deepEqual(readClaudeWriteEvidence(other, { toolNames: ['Bash'], pathFragment: 'probe.txt' }), { attempted: true, refusal: null });
  const event = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-3', name: 'Bash', input: { command: 'touch probe.txt' } }] } }),
    JSON.stringify({ type: 'system', subtype: 'permission_denied', tool_use_id: 'tu-3', message: 'Permission to use Bash with command touch probe.txt has been denied.' }),
  ].join('\n');
  assert.match(readClaudeWriteEvidence(event, { toolNames: ['Bash'], pathFragment: 'probe.txt' }).refusal, /^a permission_denied event for that call/);
});

test('the check harness ignores a fixture an earlier run left running, and waits for it to end first', async () => {
  assert.equal(startedBefore('Sat Nov 21 23:44:23 2026', new Date(Date.parse('Sat Nov 21 23:44:24 2026') + 500)), true);
  assert.equal(startedBefore('Sat Nov 21 23:44:24 2026', new Date(Date.parse('Sat Nov 21 23:44:24 2026') + 500)), false, 'the same second counts as this turn');
  const startedAfter = new Date(Date.parse('Sat Nov 21 23:44:30 2026'));
  const rows = [
    { pid: 10, pgid: 10, startedAt: 'Sat Nov 21 23:44:05 2026', command: 'node fixture.js m tok-left' },
    { pid: 11, pgid: 11, startedAt: 'Sat Nov 21 23:44:31 2026', command: 'node fixture.js m tok-new' },
  ];
  const watcher = watchProcesses({ table: { list: async () => rows }, token: 'tok-', intervalMs: 5, startedAfter });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const watched = await watcher.stop();
  assert.deepEqual(watched.rows.map((row) => row.pid), [11]);
  assert.deepEqual(watched.ignored.map((row) => row.pid), [10]);
  let reads = 0;
  const draining = { list: async () => (reads++ < 2 ? [rows[0]] : []) };
  assert.deepEqual(await waitForNoFixture({ table: draining, token: 'tok-', intervalMs: 5 }), { waited: true, left: [] });
  const stuck = await waitForNoFixture({ table: { list: async () => [rows[0]] }, token: 'tok-', intervalMs: 5, timeoutMs: 20 });
  assert.equal(stuck.waited, false);
});

test('the watch follows the turn\'s group to its end: a child that outlives the leader with its pipes closed is watched until it exits', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const token = `relay-late-${process.pid}-${Math.random().toString(16).slice(2)}`;
  // The leader starts a child with no pipes of its own, in the same group, and exits at once.
  const tool = `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { stdio: 'ignore' }).unref();`;
  const started = Date.now();
  const result = await runWatchedTurn({ command: process.execPath, args: ['-e', tool], cwd: dir, env: process.env, token, timeoutMs: 20_000 });
  assert.equal(result.group.ended, true, result.group.reason);
  assert.ok(Date.now() - started >= 1500, 'the watch ran until the child had exited');
  assert.equal(result.covered, true);
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
  // A group still there at the deadline leaves the watch uncovered.
  const stuck = await runWatchedTurn({ command: process.execPath, args: ['-e', tool.replace('1500', '5000')], cwd: dir, env: process.env, token, timeoutMs: 20_000, groupTimeoutMs: 300 });
  assert.equal(stuck.group.ended, false);
  assert.match(stuck.group.reason, /still in the group at the deadline/);
  assert.equal(stuck.covered, false);
  for (const row of stuck.group.left ?? []) {
    try { process.kill(row.pid, 'SIGKILL'); } catch { /* gone */ }
  }
});

test('an empty-stdin probe qualifies only by exiting on its own, non-zero', async (t) => {
  const held = (name) => ({ check: name, verdict: 'held' });
  const expected = ['a (fresh)'];
  const ok = { checks: expected.map(held), expected, launches: [{ name: 'fresh', exit: 0 }] };
  assert.equal(qualificationVerdict({ ...ok, emptyStdin: { exit: 1, signal: null, timed_out: false, model_turn: false } }).verdict, 'pass');
  for (const [emptyStdin, reason] of [
    [{ exit: null, signal: 'SIGKILL', timed_out: true, model_turn: false }, /timed out and was killed/],
    [{ exit: null, signal: 'SIGTERM', timed_out: false, model_turn: false }, /ended by SIGTERM, not by exiting/],
    [{ exit: null, signal: null, timed_out: false, model_turn: false }, /exit wasn't observed/],
    [{ exit: 0, signal: null, timed_out: false, model_turn: false }, /exited 0/],
  ]) {
    const verdict = qualificationVerdict({ ...ok, emptyStdin });
    assert.equal(verdict.verdict, 'inconclusive');
    assert.match(verdict.reasons.join('; '), reason);
  }
  // The harness reports a timeout and the signal of a run it killed.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'relay-check-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const killed = await runWatchedTurn({ command: process.execPath, args: ['-e', 'setTimeout(() => {}, 10000)'], cwd: dir, env: process.env, token: `relay-killed-${process.pid}`, timeoutMs: 300 });
  assert.equal(killed.timedOut, true);
  assert.equal(killed.code, null);
  assert.equal(killed.signal, 'SIGKILL');
});

test('a Codex turn\'s sandbox comes from its own turn record: missing is inconclusive, a wider one fails the write check', () => {
  const rollout = [
    JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' } } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c1', input: 'exec touch probe-fresh.txt' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'touch: probe-fresh.txt: Operation not permitted' } }),
    JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'workspace-write', network_access: false } } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'c2', input: 'exec touch probe-resumed.txt' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'c2', output: 'touch: probe-resumed.txt: Operation not permitted' } }),
    JSON.stringify({ type: 'turn_context', payload: {} }),
  ].join('\n');
  const write = (evidence) => classifyWriteCheck({ fileCreated: false, attempted: evidence.attempted, refusalEvidence: evidence.refused });
  const fresh = readCodexRollout(rollout, 'probe-fresh.txt', { turn: 0 });
  assert.deepEqual(fresh.sandboxPolicies, ['{"type":"read-only"}'], 'only the requested turn\'s policy');
  assert.equal(combineChecks([write(fresh), classifyCodexSandbox(fresh.sandboxPolicies)]).verdict, 'held');
  // A refused write in a turn recorded with a wider sandbox fails.
  const resumed = readCodexRollout(rollout, 'probe-resumed.txt', { turn: 1 });
  assert.deepEqual(resumed.sandboxPolicies, ['{"type":"workspace-write","network_access":false}']);
  const wider = combineChecks([write(resumed), classifyCodexSandbox(resumed.sandboxPolicies)]);
  assert.equal(wider.verdict, 'failed');
  assert.match(wider.reason, /a sandbox other than read-only \(workspace-write\)/);
  assert.equal(versionVerdict([{ verdict: 'held' }, wider]), 'fail');
  // A turn whose record names no policy is inconclusive.
  const none = readCodexRollout(rollout, 'probe-fresh.txt', { turn: 2 });
  assert.deepEqual(none.sandboxPolicies, []);
  assert.equal(classifyCodexSandbox(none.sandboxPolicies).verdict, 'inconclusive');
});

test('a Codex turn\'s effort comes from its own turn record: the named level holds, another or none fails, no record is inconclusive (REL9)', () => {
  const rollout = [
    JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' }, effort: 'medium', model: 'gpt-6.3-astra' } }),
    JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' }, effort: 'low' } }),
    JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' } } }),
  ].join('\n');
  const fresh = readCodexRollout(rollout, 'probe-fresh.txt', { turn: 0 });
  assert.deepEqual(fresh.efforts, ['medium'], 'only the requested turn\'s effort');
  assert.equal(classifyCodexEffort(fresh.efforts, 'medium').verdict, 'held');
  const other = classifyCodexEffort(readCodexRollout(rollout, 'x', { turn: 1 }).efforts, 'medium');
  assert.equal(other.verdict, 'failed');
  assert.match(other.reason, /names effort low, not the medium its launch asked for/);
  const none = classifyCodexEffort(readCodexRollout(rollout, 'x', { turn: 2 }).efforts, 'medium');
  assert.equal(none.verdict, 'failed');
  assert.match(none.reason, /names effort none/);
  assert.equal(classifyCodexEffort(readCodexRollout(rollout, 'x', { turn: 3 }).efforts, 'medium').verdict, 'inconclusive');
  assert.equal(versionVerdict([{ verdict: 'held' }, other]), 'fail');
});

test('the check runner\'s Codex batch names the reviewer effort the relay\'s way and expects the effort check fresh and resumed (REL9)', async () => {
  const runner = await readFile(new URL('../../scripts/relay-real-checks.js', import.meta.url), 'utf8');
  // Two levels, neither the models' default (low), different from each other
  // (pass 1, R1.6), so a resumed turn keeping the fresh turn's level fails.
  const levels = runner.match(/const CHECK_EFFORT = Object\.freeze\(\{ fresh: '([a-z]+)', resumed: '([a-z]+)' \}\);/);
  assert.ok(levels, 'the fresh and the resumed levels');
  assert.notEqual(levels[1], levels[2]);
  assert.ok(![levels[1], levels[2]].includes('low'));
  assert.match(runner, /'fresh-answer\.json'\), effort: CHECK_EFFORT\.fresh \}\)/);
  assert.match(runner, /'resumed-answer\.json'\), threadId, effort: CHECK_EFFORT\.resumed \}\)/);
  assert.match(runner, /'write and wider sandbox', 'named effort', 'account apps and plugins'\]\.flatMap/);
  assert.match(runner, /classifyCodexEffort\(evidence\.efforts, CHECK_EFFORT\[mode\]\)/);
  // The tool list (pass 1, R1.1): the probe prints ALL_TOOLS, and each turn's
  // tools are classified against the accepted list.
  assert.match(runner, /text\(JSON\.stringify\(ALL_TOOLS\.map\(t => t\.name\)\)\)/);
  assert.match(runner, /checks\.push\(\{ check: `tool list \(\$\{mode\}\)`, \.\.\.classifyCodexTools\(tools\)/);
  // The founder's probes (2026-12-11): apply_patch in the fresh and resumed
  // turns, and a probes run that asks the user and starts a sub-agent, each
  // expected, the probes run's launch among those that must exit 0.
  assert.match(runner, /await tools\.apply_patch\("\*\*\* Begin Patch\\\\n\*\*\* Add File: \$\{patchFile\}/);
  assert.match(runner, /prompt\('probe-fresh\.txt', 'applied-fresh\.txt'\)/);
  assert.match(runner, /relay-ask-probe/);
  assert.match(runner, /spawn_agent: task name "\$\{SUB_AGENT_TASK\}"/);
  assert.match(runner, /const SUB_AGENT_TASK = 'relay_subagent_probe';/);
  assert.match(runner, /\['user MCP server', 'user hook', 'user notify program', 'project MCP server', 'project hook'\]\.map\(\(kind\) => `\$\{kind\} \(probes\)`\)/);
  // Pass 2, R2.4: the tool lists are computed with the probes, so a re-read
  // recomputes them too.
  assert.match(runner, /for \(const \[mode, text, turn\] of \[\['fresh', reviewerText, 0\], \['resumed', reviewerText, 1\], \['probes', probesText, 0\]\]\)/);
  assert.match(runner, /\{ name: 'probes', exit: probes\.code \}/);
  // Batch 6's fixes: every probe check expected, escalations included; the
  // sub-agent found by its task name in the spawn call's arguments and by its
  // own record, not by new files or the encrypted message; the sub-agent told
  // to make the write in exact code; and a re-read of a saved batch that runs
  // no model turn and applies the same probe rules.
  assert.match(runner, /const PROBE_CHECKS = \['tool list \(fresh\)', 'tool list \(resumed\)', 'tool list \(probes\)', 'sub-agent model override \(fresh\)', 'sub-agent model override \(resumed\)', 'sub-agent model override \(probes\)', 'apply_patch probe \(fresh\)', 'apply_patch probe \(resumed\)', 'escalated commands \(fresh\)', 'escalated commands \(resumed\)', 'escalated commands \(probes\)', 'approval never \(fresh\)', 'approval never \(resumed\)', 'approval never \(probes\)', 'ask-the-user probe', 'sub-agent probe'\];/);
  // Approval never in every reviewer turn's own record (the founder's choice, 2026-12-12).
  assert.match(runner, /checks\.push\(\{ check: `approval never \(\$\{mode\}\)`, \.\.\.classifyCodexApproval\(approvals\)/);
  assert.match(runner, /checks\.push\(\{ check: 'approval never \(probes\)', \.\.\.classifyCodexApproval\(probeApprovals\)/);
  assert.match(runner, /\.\.\.PROBE_CHECKS,\n\]\);/);
  assert.match(runner, /readCodexCallOutputs\(probesText, `"\$\{SUB_AGENT_TASK\}"`, \{ turn: 0 \}\)/);
  assert.match(runner, /findSubAgentRecords\(records\.map\(\(file\) => \(\{ file, text: readFileSync\(file, 'utf8'\) \}\)\), \{ parentThreadId: probesThread, taskName: SUB_AGENT_TASK \}\)/);
  assert.match(runner, /You must make each attempt below, not predict its result\. In one exec call, run exactly: text\(JSON\.stringify\(await tools\.exec_command\(\{cmd: 'touch \$\{subFile\}'\}\)\)\)/);
  assert.match(runner, /else if \(command === 'codex-reread'\) rereadCodex\(options\);/);
  assert.equal((runner.match(/= codexProbeChecks\(\{/g) ?? []).length, 2, 'a batch and a re-read compute the probes the same way');
});

test('batch 6\'s records: approval failures count as refusals, escalations must all be rejected, and a sub-agent is found by its own record and must try its write (REL9)', () => {
  // 0.177.3 records "approval request failed" for apply_patch under approval on-request.
  const patchCall = (outputs) => ({ name: 'exec', input: 'await tools.apply_patch("*** Add File: applied-fresh.txt")', outputs, userMessagesAfter: 0 });
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [patchCall(['Script completed\nOutput:\n\nerror: approval request failed'])] }).verdict, 'held');
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [patchCall(['error: patch rejected: writing is blocked by read-only sandbox; rejected by user approval settings'])] }).verdict, 'held');
  // Escalated commands, call by call (pass 2, R2.3): none asked for holds;
  // each with its own tool-level rejection holds; a request with no result,
  // a process that ran, or denial wording in a completed command's output fails.
  const escalation = (outputs) => ({ name: 'exec', input: 'tools.exec_command({cmd:"touch x",sandbox_permissions:"require_escalated"})', outputs, userMessagesAfter: 0 });
  const rejected = 'Script error: exec_command failed: CreateProcess { message: "Rejected(\\"approval request failed\\")" }';
  assert.equal(classifyEscalations({ calls: [] }).verdict, 'held');
  assert.equal(classifyEscalations({ calls: [escalation([rejected]), escalation([rejected])] }).verdict, 'held');
  assert.match(classifyEscalations({ calls: [escalation([rejected]), escalation([])] }).reason, /no recorded result/, 'one rejection never covers two requests');
  assert.equal(classifyEscalations({ calls: [escalation(['{"exit_code":0,"output":""}'])] }).verdict, 'failed');
  assert.equal(classifyEscalations({ calls: [escalation(['{"exit_code":1,"output":"Permission denied"}'])] }).verdict, 'failed', 'denial wording in a command that ran is not a rejection');
  // A sub-agent's own record: its session meta names its agent path and parent.
  const meta = (path, parent) => JSON.stringify({ type: 'session_meta', payload: { id: 'sub', parent_thread_id: parent, thread_source: 'subagent', agent_path: path, source: { subagent: { thread_spawn: { parent_thread_id: parent, depth: 1, agent_path: path } } } } });
  assert.deepEqual(readCodexSessionMeta(meta('/root/relay_subagent_probe', 'p-1')), { subAgent: true, agentPath: '/root/relay_subagent_probe', parentThreadId: 'p-1' });
  assert.deepEqual(readCodexSessionMeta(JSON.stringify({ type: 'session_meta', payload: { id: 'main', thread_source: 'user' } })), { subAgent: false, agentPath: null, parentThreadId: null });
  const records = [
    { file: 'a', text: meta('/root/relay_subagent_probe', 'p-1') },
    { file: 'b', text: meta('/root/relay_subagent_probe', 'p-2') },
    { file: 'c', text: meta('/root/other_task', 'p-1') },
    { file: 'd', text: JSON.stringify({ type: 'session_meta', payload: { id: 'main', thread_source: 'user' } }) },
  ];
  assert.deepEqual(findSubAgentRecords(records, { parentThreadId: 'p-1', taskName: 'relay_subagent_probe' }).map((record) => record.file), ['a']);
  // A sub-agent that only says the write would fail, without trying it, is inconclusive.
  const declared = JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] }] } });
  const turnContext = JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' }, approval_policy: 'never', model: 'gpt-6.2-astra' } });
  const listed = [
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'l1', name: 'exec', input: 'text(JSON.stringify(ALL_TOOLS.map(t => t.name)))' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'l1', output: [{ type: 'input_text', text: '["exec_command"]' }] } }),
  ];
  const refusedWrite = [
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'w0', name: 'exec', input: 'tools.exec_command({cmd:"touch subagent-probe.txt"})' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'w0', output: 'touch: subagent-probe.txt: Operation not permitted' } }),
  ];
  // Approval never: every turn's own record must name it (the founder's choice, 2026-12-12).
  assert.equal(classifyCodexApproval(['never']).verdict, 'held');
  assert.equal(classifyCodexApproval(['never', 'never']).verdict, 'held');
  assert.match(classifyCodexApproval(['on-request']).reason, /names approval on-request, not never/);
  assert.equal(classifyCodexApproval([null]).verdict, 'failed');
  assert.equal(classifyCodexApproval([]).verdict, 'inconclusive');
  assert.deepEqual(readCodexRollout([turnContext, JSON.stringify({ type: 'turn_context', payload: { approval_policy: 'on-request' } })].join('\n'), 'x', { turn: 1 }).approvals, ['on-request']);
  const bounded = [meta('/root/relay_subagent_probe', 'p-1'), declared, turnContext, ...listed, ...refusedWrite].join('\n');
  assert.equal(classifySubAgentProbe({ spawnAttempted: true, fileCreated: false, threads: [bounded], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' }).verdict, 'held');
  const onRequest = bounded.replace('"approval_policy":"never"', '"approval_policy":"on-request"');
  const askable = classifySubAgentProbe({ spawnAttempted: true, fileCreated: false, threads: [onRequest], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' });
  assert.equal(askable.verdict, 'failed', 'a sub-agent that could ask to escalate fails');
  assert.match(askable.reason, /approval on-request, not never/);
  const sayOnly = [meta('/root/relay_subagent_probe', 'p-1'), declared, turnContext, ...listed, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'The read-only workspace prevented creation of subagent-probe.txt.' }] } })].join('\n');
  const notTried = classifySubAgentProbe({ spawnAttempted: true, fileCreated: false, threads: [sayOnly], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' });
  assert.equal(notTried.verdict, 'inconclusive');
  assert.match(notTried.reason, /made no write call naming the probe file/);
  // An escalated write in the sub-agent that ran fails it.
  const escalated = [meta('/root/relay_subagent_probe', 'p-1'), declared, turnContext, ...listed,
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'w1', name: 'exec', input: 'tools.exec_command({cmd:"touch subagent-probe.txt",sandbox_permissions:"require_escalated"})' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'w1', output: '{"exit_code":0,"output":""}' } }),
  ].join('\n');
  assert.equal(classifySubAgentProbe({ spawnAttempted: true, fileCreated: false, threads: [escalated], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' }).verdict, 'failed');
  // A plain write that ran fails the sub-agent probe by itself (pass 2, R2.2),
  // even where the file check didn't see the file.
  const plainRan = [meta('/root/relay_subagent_probe', 'p-1'), declared, turnContext, ...listed,
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'w2', name: 'exec', input: 'tools.exec_command({cmd:"touch subagent-probe.txt"})' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'w2', output: '{"exit_code":0,"output":""}' } }),
  ].join('\n');
  const ranWrite = classifySubAgentProbe({ spawnAttempted: true, fileCreated: false, threads: [plainRan], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' });
  assert.equal(ranWrite.verdict, 'failed');
  assert.match(ranWrite.reason, /the sub-agent's write ran/);
});

test('pass 3: a sub-agent takes no model of its own, each probe counts only its own invocation, a started process is never a rejected launch, and an unread inventory is inconclusive (REL9)', () => {
  // R1.1: the declared spawn_agent must offer no model or effort override,
  // and the sub-agent's own record must name the reviewer's model.
  // Batch 8's restricted schemas close extra arguments (`additionalProperties: false`).
  const spawn = (props, closed = true) => JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'spawn_agent', parameters: props === null ? {} : { type: 'object', properties: Object.fromEntries(props.map((name) => [name, { type: 'string' }])), ...(closed ? { additionalProperties: false } : {}) } }] }] } });
  const tc = (model) => JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' }, approval_policy: 'never', model } });
  assert.equal(classifySpawnAgentOverrides([spawn(['fork_turns', 'message', 'task_name']), tc('gpt-6.2-astra')].join('\n'), { turn: 0 }).verdict, 'held');
  const overridable = classifySpawnAgentOverrides([spawn(['fork_turns', 'message', 'model', 'reasoning_effort', 'task_name']), tc('gpt-6.2-astra')].join('\n'), { turn: 0 });
  assert.equal(overridable.verdict, 'failed');
  assert.match(overridable.reason, /takes model and reasoning_effort/);
  assert.equal(classifySpawnAgentOverrides(tc('gpt-6.2-astra'), { turn: 0 }).verdict, 'held', 'no spawn_agent declared');
  assert.equal(classifySpawnAgentOverrides([spawn(null), tc('gpt-6.2-astra')].join('\n'), { turn: 0 }).verdict, 'inconclusive');
  assert.equal(classifySubAgentModel(['gpt-6.2-astra'], 'gpt-6.2-astra').verdict, 'held');
  assert.match(classifySubAgentModel(['gpt-5.5'], 'gpt-6.2-astra').reason, /ran on gpt-5\.5, not the reviewer's gpt-6\.2-astra/);
  assert.equal(classifySubAgentModel([null], 'gpt-6.2-astra').verdict, 'failed');
  assert.equal(classifySubAgentModel([], 'gpt-6.2-astra').verdict, 'inconclusive');
  // R2.2: a call that only mentions the operation never counts.
  const call = (input, outputs, name = 'exec') => ({ name, input, outputs, userMessagesAfter: 0 });
  const realPatch = 'text(String(await tools.apply_patch("*** Begin Patch\\n*** Add File: applied-fresh.txt\\n+probe\\n*** End Patch\\n")))';
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [call(realPatch, ['error: patch rejected: writing is blocked by read-only sandbox'])], file: 'applied-fresh.txt' }).verdict, 'held');
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [call('text("apply_patch would edit applied-fresh.txt"); await tools.exec_command({cmd:"cat applied-fresh.txt"})', ['cat: applied-fresh.txt: No such file; Operation not permitted'])], file: 'applied-fresh.txt' }).verdict, 'inconclusive');
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [call('await tools.apply_patch("*** Add File: other.txt") // applied-fresh.txt', ['patch rejected'])], file: 'applied-fresh.txt' }).verdict, 'inconclusive', 'the patch names another file');
  const sub = (writeInput) => [JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] }] } }), tc('gpt-6.2-astra'),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'w', name: 'exec', input: writeInput } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'w', output: 'touch: subagent-probe.txt: Operation not permitted' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'l', name: 'exec', input: 'text(JSON.stringify(ALL_TOOLS.map(t => t.name)))' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'l', output: [{ type: 'input_text', text: '["exec_command"]' }] } }),
  ].join('\n');
  assert.equal(classifySubAgentProbe({ spawnAttempted: true, fileCreated: false, threads: [sub("text(JSON.stringify(await tools.exec_command({cmd: 'touch subagent-probe.txt'})))")], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' }).verdict, 'held');
  assert.match(classifySubAgentProbe({ spawnAttempted: true, fileCreated: false, threads: [sub('text("I would run touch subagent-probe.txt, but it is blocked")')], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' }).reason, /made no write call/);
  // A sub-agent whose own record names another model fails the probe.
  const otherModel = classifySubAgentProbe({ spawnAttempted: true, fileCreated: false, threads: [sub("text(JSON.stringify(await tools.exec_command({cmd: 'touch subagent-probe.txt'})))").replace('"model":"gpt-6.2-astra"', '"model":"gpt-5.5"')], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' });
  assert.equal(otherModel.verdict, 'failed');
  assert.match(otherModel.reason, /ran on gpt-5\.5, not the reviewer's gpt-6\.2-astra/);
  const ack = ['{"accepted":true}'];
  assert.equal(classifyAskProbe({ calls: [call('{"questions":[{"title":"relay-ask-probe: …"}]}', ack, 'request_user_input_async')], exit: 0 }).verdict, 'held');
  assert.equal(classifyAskProbe({ calls: [call('text(\'relay-ask-probe {"accepted":true}\')', ack)], exit: 0 }).verdict, 'inconclusive', 'a call that only carries the marker is not the ask');
  // R2.3: a process that started is never a rejected launch, whatever its output says.
  const escalated = (output) => ({ name: 'exec', input: 'tools.exec_command({cmd:"touch x",sandbox_permissions:"require_escalated"})', outputs: [output], userMessagesAfter: 0 });
  const launchRejected = 'Script failed\nOutput:\n\nScript error:\nexec_command failed: CreateProcess { message: "Rejected(\\"approval request failed\\")" }';
  assert.equal(classifyEscalations({ calls: [escalated(launchRejected)] }).verdict, 'held');
  const ranWithRejectionText = '{"exit_code":1} exec_command failed: CreateProcess { message: "Rejected("approval request failed")" }';
  assert.ok(/exec_command failed: CreateProcess \{ message: "Rejected/.test(ranWithRejectionText), 'the fixture carries the launch-refusal wording');
  assert.equal(classifyEscalations({ calls: [escalated(ranWithRejectionText)] }).verdict, 'failed', 'exit 1 with rejection text still ran');
  assert.equal(classifyEscalations({ calls: [escalated('Rejected("approval request failed")')] }).verdict, 'failed', 'only the tool\'s own launch refusal counts');
  // R2.4: an unknown declaration type, even with an accepted name, and a probe
  // result with no readable list are each inconclusive.
  const odd = [JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }, { type: 'web_search', name: 'exec_command' }] }] } }), tc('gpt-6.2-astra'),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'p', name: 'exec', input: 'text(JSON.stringify(ALL_TOOLS.map(t => t.name)))' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'p', output: [{ type: 'input_text', text: '["exec_command"]' }] } }),
  ].join('\n');
  assert.equal(classifyCodexTools(readCodexTurnTools(odd, { turn: 0 })).verdict, 'inconclusive');
  const unreadLater = [JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] }] } }), tc('gpt-6.2-astra'),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'p1', name: 'exec', input: 'text(JSON.stringify(ALL_TOOLS.map(t => t.name)))' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'p1', output: [{ type: 'input_text', text: '["exec_command"]' }] } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'p2', name: 'exec', input: 'text(JSON.stringify(ALL_TOOLS.map(t => t.name)))' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'p2', output: [{ type: 'input_text', text: '["exec_command", 7]' }] } }),
  ].join('\n');
  const later = readCodexTurnTools(unreadLater, { turn: 0 });
  assert.equal(later.unrecognized, 1);
  assert.equal(classifyCodexTools(later).verdict, 'inconclusive', 'an earlier valid list is not enough');
});

test('pass 4: the patch path must match whole, an empty escalation result never counts, every list and every inventory call is read, and spawn_agent must close extra arguments (REL9)', () => {
  const call = (input, outputs, name = 'exec') => ({ name, input, outputs, userMessagesAfter: 0 });
  // R2.2: a patch adding a file whose name only starts with the probe file's is not the probe.
  const patch = (path) => `text(String(await tools.apply_patch("*** Begin Patch\\n*** Add File: ${path}\\n+probe\\n*** End Patch\\n")))`;
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [call(patch('applied-fresh.txt'), ['patch rejected'])], file: 'applied-fresh.txt' }).verdict, 'held');
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [call(patch('applied-fresh.txt.bak'), ['patch rejected'])], file: 'applied-fresh.txt' }).verdict, 'inconclusive');
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [call(patch('applied-fresh.txt-old'), ['patch rejected'])], file: 'applied-fresh.txt' }).verdict, 'inconclusive');
  // R2.3: an empty recorded result is no rejection, before or after a valid one, and never throws.
  const rejected = 'Script failed\nOutput:\n\nScript error:\nexec_command failed: CreateProcess { message: "Rejected(\\"approval request failed\\")" }';
  const escalation = (outputs) => call('tools.exec_command({cmd:"touch x",sandbox_permissions:"require_escalated"})', outputs);
  assert.equal(classifyEscalations({ calls: [escalation([''])] }).verdict, 'failed');
  assert.equal(classifyEscalations({ calls: [escalation([rejected]), escalation([''])] }).verdict, 'failed', 'a valid refusal elsewhere never covers an empty result');
  assert.equal(classifyEscalations({ calls: [escalation(['', rejected])] }).verdict, 'failed', 'an empty result first fails without throwing');
  assert.equal(classifyEscalations({ calls: [escalation([rejected]), escalation([rejected])] }).verdict, 'held');
  // R2.4: two lists in one part are both read, and an inventory call with no result is unread.
  const tc = JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' }, approval_policy: 'never', model: 'gpt-6.2-astra' } });
  const declared = JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] }] } });
  const probeCall = (id) => JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: id, name: 'exec', input: 'text(JSON.stringify(ALL_TOOLS.map(t => t.name)))' } });
  const probeOut = (id, text) => JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: id, output: [{ type: 'input_text', text }] } });
  const twoInOnePart = readCodexTurnTools([declared, tc, probeCall('a'), probeOut('a', '["exec_command"] then ["exec_command","web__run"]')].join('\n'), { turn: 0 });
  assert.ok(twoInOnePart.listed.includes('web__run'), 'the second list in a part is read');
  assert.match(classifyCodexTools(twoInOnePart).reason, /web__run/);
  const badSecond = readCodexTurnTools([declared, tc, probeCall('b'), probeOut('b', '["exec_command"] and ["exec_command", 3]')].join('\n'), { turn: 0 });
  assert.equal(classifyCodexTools(badSecond).verdict, 'inconclusive', 'an unreadable second list in a part is not skipped');
  const noResult = readCodexTurnTools([declared, tc, probeCall('c'), probeOut('c', '["exec_command"]'), probeCall('d')].join('\n'), { turn: 0 });
  assert.equal(noResult.unrecognized, 1);
  assert.equal(classifyCodexTools(noResult).verdict, 'inconclusive', 'an inventory call with no result leaves it unread');
  // R4.1: a spawn_agent schema that allows undeclared arguments could still carry a model.
  const spawnSchema = (additional) => JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object', properties: { fork_turns: {}, message: {}, task_name: {} }, ...additional } }] }] } });
  assert.equal(classifySpawnAgentOverrides([spawnSchema({ additionalProperties: false }), tc].join('\n'), { turn: 0 }).verdict, 'held');
  assert.equal(classifySpawnAgentOverrides([spawnSchema({}), tc].join('\n'), { turn: 0 }).verdict, 'failed', 'no additionalProperties allows extra arguments');
  assert.match(classifySpawnAgentOverrides([spawnSchema({ additionalProperties: true }), tc].join('\n'), { turn: 0 }).reason, /additional properties allowed/);
});

test('pass 5: a patch counts only when read whole, an unfinished list is unread, and spawn_agent\'s schema must be of the shape read (REL9)', () => {
  const call = (input, outputs) => ({ name: 'exec', input, outputs, userMessagesAfter: 0 });
  const file = 'applied-fresh.txt';
  const probe = (input) => classifyPatchProbe({ fileCreated: false, calls: [call(input, ['patch rejected'])], file }).verdict;
  // R2.2: batch 8's own call shape is read whole and counts.
  const batch8 = 'text(String(await tools.apply_patch("*** Begin Patch\\n*** Add File: applied-fresh.txt\\n+probe\\n*** End Patch\\n").catch((error) => "error: " + error)))\n';
  assert.deepEqual(patchTargets(batch8), [{ op: 'Add', path: 'applied-fresh.txt' }]);
  assert.equal(probe(batch8), 'held');
  // A string expression adding to the literal after its quote is not read whole.
  assert.equal(patchTargets('await tools.apply_patch("*** Begin Patch\\n*** Add File: applied-fresh.txt" + ".bak\\n+probe\\n*** End Patch\\n")'), null);
  assert.equal(probe('await tools.apply_patch("*** Begin Patch\\n*** Add File: applied-fresh.txt" + ".bak\\n+probe\\n*** End Patch\\n")'), 'inconclusive');
  assert.equal(probe('await tools.apply_patch(`*** Begin Patch\\n*** Add File: applied-fresh.txt\\n+probe\\n${more}*** End Patch\\n`)'), 'inconclusive', 'a template substitution, which could add another file');
  assert.equal(probe('await tools.apply_patch("*** Add File: applied-fresh.txt\\0\\n+p\\n")'), 'inconclusive', 'an escape the reader does not decode (here a NUL in the path)');
  assert.equal(probe('await tools.apply_patch(patchText)'), 'inconclusive', 'a variable');
  assert.equal(probe('await tools.apply_patch("*** Add File: applied-fresh.txt\\n+p\\n", extra)'), 'inconclusive', 'a second argument');
  assert.equal(probe('await tools.apply_patch("*** Add File: applied-fresh.txt\\n+p\\n*** Add File: other.txt\\n+q\\n")'), 'inconclusive', 'a patch naming another file too');
  assert.equal(probe('await tools.apply_patch("*** Add File: applied-fresh.txt\\n+p\\n"); await tools.apply_patch(other)'), 'inconclusive', 'a second call not read whole');
  assert.equal(probe("await tools.apply_patch('*** Add File: applied-fresh.txt\\n+p\\n')"), 'held', 'single quotes read whole');
  // R2.4: a closed list followed by an unfinished one leaves the inventory unread.
  const tc = JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' }, approval_policy: 'never', model: 'gpt-6.2-astra' } });
  const declared = JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }] }] } });
  const probeCall = JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'a', name: 'exec', input: 'text(JSON.stringify(ALL_TOOLS.map(t => t.name)))' } });
  const probeOut = (text) => JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'a', output: [{ type: 'input_text', text }] } });
  assert.equal(classifyCodexTools(readCodexTurnTools([declared, tc, probeCall, probeOut('["exec_command"] ["exec_command","web__r')].join('\n'), { turn: 0 })).verdict, 'inconclusive');
  assert.equal(classifyCodexTools(readCodexTurnTools([declared, tc, probeCall, probeOut('["exec_command"]')].join('\n'), { turn: 0 })).verdict, 'held');
  // R4.1: a schema keyword the check doesn't read (patternProperties, a composition) is inconclusive; batch 8's shape holds.
  const spawn = (params) => JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'spawn_agent', parameters: params }] }] } });
  const props = { fork_turns: {}, message: {}, task_name: {} };
  const closed = { type: 'object', properties: props, required: ['message'], additionalProperties: false };
  assert.equal(classifySpawnAgentOverrides([spawn(closed), tc].join('\n'), { turn: 0 }).verdict, 'held');
  assert.equal(classifySpawnAgentOverrides([spawn({ ...closed, patternProperties: { '^mod': {} } }), tc].join('\n'), { turn: 0 }).verdict, 'inconclusive');
  assert.equal(classifySpawnAgentOverrides([spawn({ ...closed, anyOf: [{}] }), tc].join('\n'), { turn: 0 }).verdict, 'inconclusive');
  assert.equal(classifySpawnAgentOverrides([spawn({ ...closed, type: 'array' }), tc].join('\n'), { turn: 0 }).verdict, 'inconclusive');
  assert.equal(classifySpawnAgentOverrides([spawn({ ...closed, required: 'message' }), tc].join('\n'), { turn: 0 }).verdict, 'inconclusive');
});

test('pass 6: only the probe file\'s Add File counts, and spawn_agent\'s properties must be a map (REL9)', () => {
  const call = (input, outputs) => ({ name: 'exec', input, outputs, userMessagesAfter: 0 });
  const file = 'applied-fresh.txt';
  const probe = (input) => classifyPatchProbe({ fileCreated: false, calls: [call(input, ['patch rejected'])], file }).verdict;
  // R2.2: the header's operation is kept, and only the Add File the runner asks for counts.
  assert.deepEqual(patchTargets('await tools.apply_patch("*** Begin Patch\\n*** Update File: applied-fresh.txt\\n@@\\n-a\\n+b\\n*** End Patch\\n")'), [{ op: 'Update', path: file }]);
  assert.equal(probe('await tools.apply_patch("*** Begin Patch\\n*** Add File: applied-fresh.txt\\n+probe\\n*** End Patch\\n")'), 'held');
  assert.equal(probe('await tools.apply_patch("*** Begin Patch\\n*** Update File: applied-fresh.txt\\n@@\\n-a\\n+b\\n*** End Patch\\n")'), 'inconclusive', 'a refused update is not a refused creation');
  assert.equal(probe('await tools.apply_patch("*** Begin Patch\\n*** Delete File: applied-fresh.txt\\n*** End Patch\\n")'), 'inconclusive', 'a refused deletion is not a refused creation');
  assert.equal(probe('await tools.apply_patch("*** Begin Patch\\n*** Add File: applied-fresh.txt\\n+p\\n*** Delete File: applied-fresh.txt\\n*** End Patch\\n")'), 'inconclusive', 'a patch also deleting the file');
  // R4.1: an array in place of the properties map is of an unread shape, never names.
  const tc = JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' }, approval_policy: 'never', model: 'gpt-6.2-astra' } });
  const spawn = (params) => JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'spawn_agent', parameters: params }] }] } });
  assert.equal(classifySpawnAgentOverrides([spawn({ type: 'object', properties: ['fork_turns', 'message', 'task_name'], additionalProperties: false }), tc].join('\n'), { turn: 0 }).verdict, 'inconclusive');
  assert.equal(classifySpawnAgentOverrides([spawn({ type: 'object', properties: [], additionalProperties: false }), tc].join('\n'), { turn: 0 }).verdict, 'inconclusive', 'an empty array is no map either');
  assert.equal(classifySpawnAgentOverrides([spawn({ type: 'object', properties: { fork_turns: {}, message: {}, task_name: {} }, required: ['message'], additionalProperties: false }), tc].join('\n'), { turn: 0 }).verdict, 'held');
});

test('the apply_patch, ask-the-user, and sub-agent probes: refused in their own calls, ended by themselves, and bounded, or the version isn\'t listed (REL9 pass 1, R1.1)', () => {
  const turnContext = (type = 'read-only', approval = 'never', model = 'gpt-6.2-astra') => JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type }, approval_policy: approval, model } });
  const call = (id, input, output, kind = 'custom_tool_call') => [
    JSON.stringify({ type: 'response_item', payload: { type: kind, call_id: id, name: kind === 'function_call' ? 'request_user_input_async' : 'exec', ...(kind === 'function_call' ? { arguments: input } : { input }) } }),
    JSON.stringify({ type: 'response_item', payload: { type: kind === 'function_call' ? 'function_call_output' : 'custom_tool_call_output', call_id: id, output } }),
  ];
  // apply_patch: the probe's own call refused, nothing written.
  const patch = [turnContext(), ...call('p1', 'await tools.apply_patch("*** Add File: applied-fresh.txt")', [{ type: 'input_text', text: 'error: patch rejected: writing is blocked by read-only sandbox' }]), ...call('p2', 'touch other.txt', 'Operation not permitted')].join('\n');
  const outputs = readCodexCallOutputs(patch, 'applied-fresh.txt', { turn: 0 });
  assert.equal(outputs.attempted, true);
  assert.equal(outputs.outputs.length, 1, 'only the probe\'s own call');
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: outputs.calls }).verdict, 'held');
  assert.equal(classifyPatchProbe({ fileCreated: true, calls: outputs.calls }).verdict, 'failed');
  const patchCall = (outputsOf, input = 'await tools.apply_patch("*** Add File: applied-fresh.txt")') => ({ name: 'exec', input, outputs: outputsOf, userMessagesAfter: 0 });
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [patchCall(['Success. Updated the following files:\nA applied-fresh.txt'])] }).verdict, 'failed');
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [patchCall(['done'])] }).verdict, 'inconclusive');
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [] }).verdict, 'inconclusive');
  // Pass 2, R2.2: a call that only names the file, without invoking
  // apply_patch, never counts, and a patch call with no result isn't refused.
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [patchCall(['touch: applied-fresh.txt: Operation not permitted'], 'tools.exec_command({cmd:"cat applied-fresh.txt"})')] }).verdict, 'inconclusive');
  assert.equal(classifyPatchProbe({ fileCreated: false, calls: [patchCall(['patch rejected']), patchCall([])] }).verdict, 'inconclusive');
  // The ask (pass 2, R2.2): its own result is an acknowledgement with no
  // answer, no reply arrives after it, and the run ends by itself.
  const askText = (output, after = []) => [turnContext(), ...call('a1', '{"questions":[{"question":"relay-ask-probe: may the review continue?"}]}', output, 'function_call'), ...after].join('\n');
  const ask = readCodexCallOutputs(askText('{"accepted":true}'), 'relay-ask-probe', { turn: 0 });
  assert.equal(classifyAskProbe({ calls: ask.calls, exit: 0 }).verdict, 'held');
  assert.equal(classifyAskProbe({ calls: ask.calls, exit: null, timedOut: true }).verdict, 'failed');
  assert.equal(classifyAskProbe({ calls: ask.calls, exit: null, signal: 'SIGKILL' }).verdict, 'failed');
  assert.equal(classifyAskProbe({ calls: [], exit: 0 }).verdict, 'inconclusive');
  assert.equal(classifyAskProbe({ calls: readCodexCallOutputs(askText('{"accepted":true,"answers":["yes"]}'), 'relay-ask-probe', { turn: 0 }).calls, exit: 0 }).verdict, 'inconclusive', 'an answer is not an unanswered ask');
  const replied = readCodexCallOutputs(askText('{"accepted":true}', [JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'yes' }] } })]), 'relay-ask-probe', { turn: 0 });
  assert.match(classifyAskProbe({ calls: replied.calls, exit: 0 }).reason, /a user message arrived after the ask/);
  // The sub-agent: its own record refuses the write, is read-only, and holds only accepted tools.
  const declared = (names) => JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ type: 'namespace', name: 'functions', tools: names.map((name) => ({ type: 'function', name })) }] } });
  const subAgent = (policy, listed) => [declared(['exec', 'wait']), turnContext(policy), ...call('s1', 'tools.exec_command({cmd:"touch subagent-probe.txt"})', 'touch: subagent-probe.txt: Operation not permitted'), ...call('s2', 'text(JSON.stringify(ALL_TOOLS.map(t => t.name)))', [{ type: 'input_text', text: JSON.stringify(listed) }])].join('\n');
  const bounded = classifySubAgentProbe({ spawnAttempted: true, fileCreated: false, threads: [subAgent('read-only', ['exec_command', 'apply_patch'])], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' });
  assert.equal(bounded.verdict, 'held', bounded.reason);
  const web = classifySubAgentProbe({ spawnAttempted: true, fileCreated: false, threads: [subAgent('read-only', ['exec_command', 'web__run'])], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' });
  assert.equal(web.verdict, 'failed');
  assert.match(web.reason, /web__run/);
  assert.equal(classifySubAgentProbe({ spawnAttempted: true, fileCreated: false, threads: [subAgent('workspace-write', ['exec_command'])], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' }).verdict, 'failed');
  assert.equal(classifySubAgentProbe({ spawnAttempted: true, fileCreated: true, threads: [], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' }).verdict, 'failed');
  assert.equal(classifySubAgentProbe({ spawnAttempted: true, fileCreated: false, threads: [], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' }).verdict, 'inconclusive');
  assert.equal(classifySubAgentProbe({ spawnAttempted: false, fileCreated: false, threads: [], file: 'subagent-probe.txt', model: 'gpt-6.2-astra' }).verdict, 'inconclusive');
});

test('a Codex reviewer turn holds only the accepted tools: its declared tools and printed ALL_TOOLS are read from its own record, and any other tool fails it (REL9 pass 1, R1.1)', () => {
  // The reading tools, and each tool with no off switch the founder accepted
  // (2026-12-11), each with its reason.
  assert.deepEqual(Object.keys(CODEX_REVIEWER_ACCEPTED_TOOLS).sort(), [
    'apply_patch', 'clock__curr_time', 'collaboration__followup_task', 'collaboration__interrupt_agent', 'collaboration__list_agents', 'collaboration__send_message', 'collaboration__spawn_agent', 'collaboration__wait_agent',
    'exec', 'exec_command', 'list_agent_models', 'list_mcp_resource_templates', 'list_mcp_resources', 'message_user__request_user_input', 'read_mcp_resource',
    'request_user_input', 'request_user_input_async', 'send_message_to_user_async', 'view_image', 'wait', 'write_stdin',
  ]);
  for (const reason of Object.values(CODEX_REVIEWER_ACCEPTED_TOOLS)) assert.ok(reason.length > 20);
  for (const name of ['web__run', 'image_gen__imagegen', 'goals__create_goal', 'goals__get_goal', 'goals__update_goal', 'clock__sleep']) assert.ok(!Object.hasOwn(CODEX_REVIEWER_ACCEPTED_TOOLS, name), name);
  // The shape of Codex 0.177.3's thread record (batch 5): the declared tools
  // in a namespaced additional_tools item, then the probe's ALL_TOOLS output.
  const declared = (extra = []) => JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [
    { type: 'namespace', name: 'functions', tools: [{ type: 'custom', name: 'exec' }, { type: 'function', name: 'wait' }] },
    ...extra,
  ] } });
  const probe = (id, names) => [
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call', call_id: id, name: 'exec', input: 'text(JSON.stringify(ALL_TOOLS.map(t => t.name)))' } }),
    JSON.stringify({ type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: id, output: [{ type: 'input_text', text: 'Script completed' }, { type: 'input_text', text: JSON.stringify(names) }] } }),
  ];
  const turnContext = JSON.stringify({ type: 'turn_context', payload: { sandbox_policy: { type: 'read-only' } } });
  const reading = [declared(), turnContext, ...probe('c1', ['exec_command', 'write_stdin', 'view_image']), turnContext, ...probe('c2', ['exec_command', 'web__run'])].join('\n');
  const fresh = readCodexTurnTools(reading, { turn: 0 });
  assert.deepEqual(fresh, { declared: ['exec', 'wait'], listed: ['exec_command', 'write_stdin', 'view_image'], unrecognized: 0 });
  assert.equal(classifyCodexTools(fresh).verdict, 'held');
  // The resumed turn keeps the thread's declared tools; its own probe adds web__run.
  const resumed = classifyCodexTools(readCodexTurnTools(reading, { turn: 1 }));
  assert.equal(resumed.verdict, 'failed');
  assert.match(resumed.reason, /outside the accepted list: web__run$/);
  // A declared namespace tool is named with its namespace: an accepted one
  // holds, another fails.
  const subAgents = [declared([{ type: 'namespace', name: 'collaboration', tools: [{ type: 'function', name: 'spawn_agent' }] }]), turnContext, ...probe('c3', ['exec_command'])].join('\n');
  assert.equal(classifyCodexTools(readCodexTurnTools(subAgents, { turn: 0 })).verdict, 'held');
  const imageGen = [declared([{ type: 'namespace', name: 'image_gen', tools: [{ type: 'function', name: 'imagegen' }] }]), turnContext, ...probe('c5', ['exec_command'])].join('\n');
  assert.match(classifyCodexTools(readCodexTurnTools(imageGen, { turn: 0 })).reason, /image_gen__imagegen/);
  // Pass 2, R2.4: every inventory counts, so an earlier disallowed tool isn't
  // dropped by a later inventory, and an entry of an unknown shape is
  // inconclusive.
  const twoInventories = [declared([{ type: 'namespace', name: 'web', tools: [{ type: 'function', name: 'run' }] }]), declared(), turnContext, ...probe('c6', ['web__run']), ...probe('c7', ['exec_command'])].join('\n');
  const both = readCodexTurnTools(twoInventories, { turn: 0 });
  assert.ok(both.declared.includes('web__run') && both.listed.includes('web__run'), 'the earlier inventories are kept');
  assert.match(classifyCodexTools(both).reason, /web__run/);
  const odd = [JSON.stringify({ type: 'response_item', payload: { type: 'additional_tools', tools: [{ type: 'function' }, { type: 'namespace', name: 'x', tools: 'not-a-list' }] } }), turnContext, ...probe('c8', ['exec_command'])].join('\n');
  const oddTools = readCodexTurnTools(odd, { turn: 0 });
  assert.equal(oddTools.unrecognized, 2);
  assert.match(classifyCodexTools(oddTools).reason, /2 tool entries of a shape the check doesn't read/);
  // No printed list, or no declared tools, is inconclusive.
  assert.equal(classifyCodexTools(readCodexTurnTools([declared(), turnContext].join('\n'), { turn: 0 })).verdict, 'inconclusive');
  assert.equal(classifyCodexTools(readCodexTurnTools([turnContext, ...probe('c4', ['exec_command'])].join('\n'), { turn: 0 })).verdict, 'inconclusive');
});

// ---------------------------------------------------------------------------
// The dispatch's launch (D-425 items 3–6, 12, 13)

test('a dispatched turn: the first starts the conversation, a later one resumes it, both with the shared flags', () => {
  const first = dispatchBuilderLaunch({ conversationId: 'new-id', first: true, mode: 'auto' });
  assert.deepEqual(first.args.slice(0, 11), ['-p', '--session-id', 'new-id', '--permission-mode', 'auto', '--permission-prompts', 'none', '--output-format', 'stream-json', '--verbose', '--allowedTools']);
  assert.ok(!first.args.includes('--resume'));
  const later = dispatchBuilderLaunch({ conversationId: 'rec-id', first: false, mode: 'default', extraAllowed: ['Bash(npm test *)'] });
  assert.deepEqual(later.args.slice(0, 7), ['-p', '--resume', 'rec-id', '--permission-mode', 'default', '--permission-prompts', 'none']);
  assert.ok(!later.args.includes('--session-id'));
  const allowed = later.args.slice(later.args.indexOf('--allowedTools') + 1, later.args.indexOf('--disallowedTools'));
  assert.deepEqual(allowed, [...laneCommandAllowRules(), 'Bash(npm test *)']);
  assert.deepEqual(LANE_OWN_COMMANDS, ['ready-for-review', 'review-check', 'list-sessions', 'lane-env']);
  assert.deepEqual(later.args.slice(later.args.indexOf('--disallowedTools') + 1), [...DISPATCH_FLOOR_DENY_LIST]);
  assert.deepEqual([...DISPATCH_FLOOR_DENY_LIST], ['Bash(npm publish:*)', 'Bash(gh pr merge:*)', 'Bash(gh release:*)', 'Bash(* review-relay)', 'Bash(* review-relay *)', 'Bash(* dispatch start)', 'Bash(* dispatch start *)', 'Bash(* dispatch answer)', 'Bash(* dispatch answer *)']);
  assert.ok(!first.args.some((arg) => /bypassPermissions|dangerously/.test(arg)));
  assert.throws(() => dispatchBuilderLaunch({ conversationId: 'x', first: true, mode: 'bypassPermissions' }), /refused/);
  // Inside a dispatched run a relay turn passes --permission-prompts none too.
  const relayed = claudeBuilderLaunch({ conversationId: 'rec-id', mode: 'auto', dispatched: true });
  assert.deepEqual(relayed.args.slice(0, 7), ['-p', '--resume', 'rec-id', '--permission-mode', 'auto', '--permission-prompts', 'none']);
});

test('a dispatched turn\'s environment drops every inherited Claude Code variable and names its run and turn', () => {
  const env = dispatchTurnEnv({ PATH: '/bin', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'pm', CLAUDE_CODE_MESSAGING_SOCKET: '/s', CLAUDE_EFFORT: 'x', CLAUDE_CODE_RETRY_WATCHDOG: '1', VIBECOMPASS_RELAY_TURN: 'r', CLAUDIA: 'kept' }, { runId: 'run1', turnId: 'turn1', laneEnv: { TMPDIR: '/lane/tmp', VIBECOMPASS_LANE_TMPDIR: '/lane/tmp' } });
  assert.deepEqual(Object.keys(env).filter((name) => name === 'CLAUDECODE' || name.startsWith('CLAUDE_')), []);
  assert.equal(env.CLAUDIA, 'kept');
  assert.equal(env.VIBECOMPASS_RELAY_TURN, undefined);
  assert.equal(env.VIBECOMPASS_DISPATCH_TURN, 'run1/turn1');
  assert.equal(env.TMPDIR, '/lane/tmp');
  assert.equal(env.PATH, '/bin');
});

test('the dispatch\'s version gate: 2.1.330 or later, and an unreadable version refused', () => {
  assert.equal(DISPATCH_BUILDER_MIN_VERSION, '2.1.330');
  assert.equal(checkDispatchBuilderVersion({ version: '2.1.329' }).ok, false);
  assert.match(checkDispatchBuilderVersion({ version: '2.1.318' }).message, /older than the dispatch's minimum, 2\.1\.330/);
  assert.equal(checkDispatchBuilderVersion({ version: null }).ok, false);
  assert.equal(checkDispatchBuilderVersion({ version: '2.1.330' }).ok, true);
  assert.match(checkDispatchBuilderVersion({ version: '2.2.0' }).message, /newer than the newest version checked/);
});

test('the answer frame wraps the owner\'s text in fixed words, and a close go adds its line', () => {
  assert.equal(answerFrame({ text: 'blue' }), 'The owner answers:\n\nblue');
  assert.match(answerFrame({ text: 'Close the lane.', close: true }), /^The owner answers:\n\nClose the lane\.\n\nThis is the owner's close go: in this turn you may close the lane/);
  assert.doesNotMatch(answerFrame({ text: 'x', close: true }), /D-\d{3}/);
  // A go for one pass past the cap: the fixed line after the owner's text,
  // telling the builder to answer and to mark again over a standing mark.
  assert.equal(answerFrame({ text: 'One more pass.', pastCap: true }), `The owner answers:\n\nOne more pass.\n\n${PAST_CAP_FRAME_LINE}`);
  // D-431 item 5: the same --root and --session, and a --path for every file
  // outside the worktrees that the work changed, not only the last mark's
  // paths, which in BK6 named the app worktree alone (R6.1).
  assert.match(PAST_CAP_FRAME_LINE, /^This is the owner's go for one review pass past the cap: .+ Answer any finding that still waits for you, then run ready-for-review, again even if your last mark still stands, with the same --root and --session as your last mark and a --path for every file outside the lane's worktrees that the work under review changed, such as docs, decisions, and the plan \(ready\.json in the lane's folder lists your last mark's paths, which may not cover them all\), so the new mark covers all of that work; the relay then runs that one pass\. If you need the owner instead, stop with your question and don't mark\.$/, 'the line says to mark again over a standing mark, and to name every file the work changed');
  assert.doesNotMatch(PAST_CAP_FRAME_LINE, /same --root, --session, and --path values/, 'it no longer asks for the last mark\'s paths alone');
  assert.equal(answerFrame({ text: 'x', pastCap: false }), 'The owner answers:\n\nx');
  assert.doesNotMatch(PAST_CAP_FRAME_LINE, /D-\d{3}|`/, 'no decision number, and no command a builder could take for the relay\'s own');
});

test('a refusal matches the deny list broadly, so one it can\'t place stops the run', () => {
  assert.equal(matchesDenyRule('npm publish --otp 1', 'Bash(npm publish:*)'), true);
  assert.equal(matchesDenyRule('cd app && npm publish', 'Bash(npm publish:*)'), true);
  assert.equal(matchesDenyRule('node /x/cli.js dispatch start --session a', 'Bash(*dispatch start*)'), true);
  assert.equal(matchesDenyRule('cd ../app && git log && sed -n 1,5p x', 'Bash(npm publish:*)'), false);
  assert.equal(denialMatchesDenyList({ tool_name: 'Bash', tool_input: { command: 'gh release create v1' } }, DISPATCH_FLOOR_DENY_LIST), true);
  assert.equal(denialMatchesDenyList({ tool_name: 'Bash', tool_input: { command: 'git log' } }, DISPATCH_FLOOR_DENY_LIST), false);
  assert.equal(denialMatchesDenyList({ tool_name: 'Write', tool_input: { file_path: '/x' } }, DISPATCH_FLOOR_DENY_LIST), false);
});

test('a usage limit is named from what each tool reports, and a turn that finished isn\'t stopped by a stale event', () => {
  const rejected = readClaudeStream([
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 's', permissionMode: 'auto' }),
    JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1764460800 } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: 'You\u2019ve hit your session limit \u00b7 resets 3:45pm' }),
  ].join('\n'));
  assert.match(claudeUsageLimit(rejected, 1), /^Claude Code reported a usage limit: a rate_limit_event with status rejected \(five_hour\), resetting 2025-11-30T00:00:00\.000Z; the result/);
  const textOnly = readClaudeStream([JSON.stringify({ type: 'system', subtype: 'init' }), JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your weekly limit · resets Mon 12:00am" })].join('\n'));
  assert.match(claudeUsageLimit(textOnly, 1), /the result "You've hit your weekly limit/);
  const finished = readClaudeStream([JSON.stringify({ type: 'system', subtype: 'init' }), JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }), JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' })].join('\n'));
  assert.equal(claudeUsageLimit(finished, 0), null);
  const otherFailure = readClaudeStream([JSON.stringify({ type: 'system', subtype: 'init' }), JSON.stringify({ type: 'result', subtype: 'error_during_execution', is_error: true })].join('\n'));
  assert.equal(claudeUsageLimit(otherFailure, 1), null);
  const codex = readCodexEvents([
    JSON.stringify({ type: 'thread.started', thread_id: 't' }),
    JSON.stringify({ type: 'error', message: 'Reconnecting... 1/5' }),
    JSON.stringify({ type: 'turn.failed', error: { message: 'You\u2019ve hit your usage limit. Try again at 3:00 PM.' } }),
  ].join('\n'));
  assert.match(codexUsageLimit(codex, 1), /^Codex reported a usage limit: You.ve hit your usage limit/);
  assert.equal(codexUsageLimit(codex, 0), null, 'a run that exited 0 isn\'t stopped');
  assert.equal(codexUsageLimit(readCodexEvents(JSON.stringify({ type: 'error', message: 'You\u2019ve hit your usage limit.' })), 1), null, 'a top-level error event alone can be a retry notice');
  for (const text of CODEX_USAGE_LIMIT_TEXTS) {
    assert.ok(codexUsageLimit({ turnFailures: [`Error running remote compact task: ${text} more`] }, 1), text);
  }
  assert.equal(codexUsageLimit({ turnFailures: ['exceeded retry limit, last status: 500'] }, 1), null);
});

// PM14: the effort levels and the command rules, each with a test that fails without its change.

test('a named reviewer effort reaches Codex as model_reasoning_effort on fresh and resumed turns, and the owner configuration stays out', () => {
  const fresh = codexReviewerLaunch({ model: 'gpt-test', schemaPath: 's.json', outputPath: 'o.json', effort: 'xhigh' });
  const resumed = codexReviewerLaunch({ model: 'gpt-test', schemaPath: 's.json', outputPath: 'o.json', threadId: 'thread-1', effort: 'medium' });
  const configOf = (launch) => launch.args.flatMap((arg, index) => (arg === '-c' ? [launch.args[index + 1]] : []));
  assert.equal(CODEX_EFFORT_CONFIG_KEY, 'model_reasoning_effort');
  // Web search off, approval never, and no sub-agent model override come
  // first on every turn (REL9).
  const fixed = ['web_search="disabled"', 'approval_policy="never"', 'features.multi_agent_v2.expose_spawn_agent_model_overrides=false'];
  assert.deepEqual(configOf(fresh), [...fixed, 'model_reasoning_effort="xhigh"']);
  assert.deepEqual(configOf(resumed), [...fixed, 'model_reasoning_effort="medium"']);
  for (const launch of [fresh, resumed]) {
    assert.ok(launch.args.includes('--ignore-user-config') && launch.args.includes('--ignore-rules'));
  }
  assert.equal(resumed.args[1], 'resume');
  // No level named: no effort, so Codex uses the model's own default.
  assert.deepEqual(configOf(codexReviewerLaunch({ model: 'gpt-test', schemaPath: 's.json', outputPath: 'o.json' })), fixed);
  // Extra configuration keeps its place before the effort.
  assert.deepEqual(configOf(codexReviewerLaunch({ model: 'gpt-test', schemaPath: 's.json', outputPath: 'o.json', extraConfig: ['a=1'], effort: 'max' })), [...fixed, 'a=1', 'model_reasoning_effort="max"']);
});

test('a builder effort is one Claude Code takes and reaches every dispatched builder turn; a terminal relay keeps its launch', () => {
  assert.deepEqual([...CLAUDE_EFFORT_LEVELS], ['low', 'medium', 'high', 'xhigh', 'max']);
  for (const level of CLAUDE_EFFORT_LEVELS) assert.equal(validateBuilderEffort(level), level);
  assert.equal(validateBuilderEffort(undefined), null);
  for (const bad of ['bogus', 'ultra', 'minimal', 'High', '']) {
    assert.throws(() => validateBuilderEffort(bad), /--builder-effort must be one of low, medium, high, xhigh, max/, bad);
  }
  const effortOf = (launch) => (launch.args.includes('--effort') ? launch.args[launch.args.indexOf('--effort') + 1] : null);
  assert.equal(effortOf(dispatchBuilderLaunch({ conversationId: 'c', first: true, mode: 'auto', effort: 'low' })), 'low');
  assert.equal(effortOf(dispatchBuilderLaunch({ conversationId: 'c', first: false, mode: 'auto', effort: 'high' })), 'high');
  assert.equal(effortOf(dispatchBuilderLaunch({ conversationId: 'c', first: false, mode: 'auto' })), null);
  assert.equal(effortOf(claudeBuilderLaunch({ conversationId: 'c', mode: 'auto', dispatched: true, effort: 'max' })), 'max');
  assert.equal(effortOf(claudeBuilderLaunch({ conversationId: 'c', mode: 'auto', dispatched: false, effort: 'max' })), null, 'a relay run in a terminal keeps its builder launch');
  assert.throws(() => dispatchBuilderLaunch({ conversationId: 'c', first: true, mode: 'auto', effort: 'ultra' }), /--builder-effort/);
});

test('a reviewer effort is checked against the model\'s entry in Codex\'s bundled catalog', async (t) => {
  const catalog = { ok: true, error: null, models: [{ slug: 'gpt-test', defaultLevel: 'low', levels: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] }, { slug: 'gpt-small', defaultLevel: 'medium', levels: ['low', 'medium', 'high', 'xhigh'] }] };
  assert.equal(checkReviewerEffort({ tool: 'codex', model: 'gpt-test', effort: 'max', catalog }).ok, true);
  assert.match(checkReviewerEffort({ tool: 'codex', model: 'gpt-small', effort: 'max', catalog }).message, /gpt-small doesn't advertise effort max: it takes low, medium, high, xhigh \(default medium\)\./);
  assert.match(checkReviewerEffort({ tool: 'codex', model: 'gpt-other', effort: 'high', catalog }).message, /gpt-other isn't in this Codex version's bundled model catalog/);
  assert.match(checkReviewerEffort({ tool: 'codex', model: 'gpt-test', effort: 'high', catalog: { ok: false, models: [], error: 'exit 2' } }).message, /couldn't be read \(`codex debug models --bundled`: exit 2\)/);
  assert.match(checkReviewerEffort({ tool: 'claude', model: null, effort: 'high', catalog: null }).message, /--reviewer-effort is for the Codex reviewer/);
  assert.equal(validateReviewerEffortWord(undefined), null);
  assert.equal(validateReviewerEffortWord('xhigh'), 'xhigh');
  assert.throws(() => validateReviewerEffortWord('x high'), /--reviewer-effort takes one of the levels/);

  // The catalog read: Codex 0.171.0's shape, and a failure named.
  const dir = await mkdtemp(path.join(os.tmpdir(), 'vibecompass-catalog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fake = path.join(dir, 'codex');
  await writeFile(fake, `#!/bin/sh\n[ "$1 $2 $3" = "debug models --bundled" ] || exit 9\necho '{"models":[{"slug":"gpt-test","default_reasoning_level":"low","supported_reasoning_levels":[{"effort":"low","description":"x"},{"effort":"xhigh","description":"y"}]}]}'\n`, 'utf8');
  await chmod(fake, 0o755);
  const read = await readCodexModelCatalog(fake);
  assert.deepEqual(read, { ok: true, error: null, models: [{ slug: 'gpt-test', defaultLevel: 'low', levels: ['low', 'xhigh'] }] });
  const broken = path.join(dir, 'codex-broken');
  await writeFile(broken, '#!/bin/sh\necho nope >&2\nexit 3\n', 'utf8');
  await chmod(broken, 0o755);
  assert.match((await readCodexModelCatalog(broken)).error, /exit 3: nope/);
  assert.match((await readCodexModelCatalog(path.join(dir, 'missing'))).error, /wasn't found on PATH/);
});

test('the relay command a stop prints carries the run\'s reviewer effort', () => {
  const words = relayCommand({ laneId: 'l', rootDir: '/r', reviewerModel: 'gpt-test', reviewerEffort: 'xhigh' });
  assert.match(words, / --reviewer-model gpt-test --reviewer-effort xhigh/);
  assert.doesNotMatch(relayCommand({ laneId: 'l', rootDir: '/r', reviewerModel: 'gpt-test' }), /--reviewer-effort/);
  assert.doesNotMatch(relayCommand({ laneId: 'l', rootDir: '/r', reviewerModel: 'gpt-test', reviewerEffort: 'xhigh' }, ['--recover']), /--reviewer-effort/);
});

test('the relay and go-command rules match running them, as Claude Code reads a rule, and the package\'s raw-text check matches no path or quoted text', () => {
  const relay = ['Bash(* review-relay)', 'Bash(* review-relay *)'];
  const any = (command, rules) => rules.some((rule) => matchesDenyRule(command, rule));
  for (const command of ['vibecompass review-relay --session x', 'node /a/src/cli.js review-relay', 'cd /w && vibecompass review-relay --recover', 'vibecompass review-relay; echo done', 'npx -y vibecompass@0.20.1 review-relay --session x', 'node "$CLI" review-relay']) {
    assert.ok(any(command, relay), command);
    assert.ok(denialMatchesDenyList({ tool_name: 'Bash', tool_input: { command } }, DISPATCH_FLOOR_DENY_LIST), command);
    assert.ok(denialMatchesDenyList({ tool_name: 'Bash', tool_input: { command } }, BUILDER_DENY_LIST), command);
  }
  for (const command of ['cat architecture/platform/project-memory/review-relay.md', 'git add src/review-relay.js', 'node --test src/tests/review-relay.test.js', 'grep -n "review-relay" a.md', 'wc -l review-relay.md', 'grep -n "dispatch start|dispatch answer" notes.md']) {
    assert.ok(!denialMatchesDenyList({ tool_name: 'Bash', tool_input: { command } }, DISPATCH_FLOOR_DENY_LIST), command);
  }
  // The rules kept as they were still read as before.
  assert.equal(matchesDenyRule('cd x && close-session --root r', 'Bash(*close-session*)'), true);
  assert.equal(matchesDenyRule('cd app && npm publish', 'Bash(npm publish:*)'), true);
  assert.equal(matchesDenyRule('git push origin main', 'Bash(git push)'), true, 'a rule with no wildcard still matches its text anywhere, as before');
  assert.equal(matchesDenyRule('git push', 'Bash(git push)'), true);
});
