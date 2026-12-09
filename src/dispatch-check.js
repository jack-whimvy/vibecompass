import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { reportAskRules, renderAskRulesReport } from './claude-settings.js';
import { dispatchAskRules } from './dispatch.js';
import { resolveLaneMarkerContext } from './lane-marker.js';
import {
  DISPATCH_BUILDER_MIN_VERSION,
  DISPATCH_BUILDER_NEWEST_CHECKED,
  SUPPORTED_REVIEWER_VERSIONS,
  checkDispatchBuilderVersion,
  describeInstall,
  readToolInstalls,
  reviewerInstallsNote,
  versionCommand,
} from './relay-adapters.js';
import { resolveReviewSettings } from './review-log.js';
import { inferToolingRootForMemoryRoot } from './session.js';
import { parseSimpleYaml } from './simple-yaml.js';

// D-431 items 1 and 2, as D-432 amends them (only the install the OS runs is
// run): `vibecompass dispatch check`, a read-only report on
// whether the dispatch can run here with the Codex reviewer. It records
// nothing, takes no lock, writes no file, and runs anywhere, inside a
// dispatched or relayed turn too. It isn't a go. The ask rules and the review
// settings are reported and never make it fail: both are the owner's choice.

const PLATFORM_NAMES = { darwin: 'macOS', linux: 'Linux', win32: 'Windows' };

/**
 * The memory root as other commands find it: --root, else a lane marker,
 * else ./.compass. With no --root, a marker that can't be read is reported
 * and makes the check not ready, since a go there would refuse too (pass 1,
 * R1.6), never replaced by ./.compass.
 */
export async function resolveCheckRoot(cwd, explicitRootDir) {
  if (explicitRootDir) return { rootDir: path.resolve(cwd, explicitRootDir), markerError: null };
  try {
    return { rootDir: (await resolveLaneMarkerContext({ cwd })).rootDir, markerError: null };
  } catch (error) {
    return { rootDir: null, markerError: error instanceof Error ? error.message : String(error) };
  }
}

/** A folder's real path, so one folder named through two paths (/tmp and /private/tmp, or a link) compares as one (pass 7, R5.1). */
async function realOrSame(dir) {
  try {
    return await realpath(dir);
  } catch {
    return path.resolve(dir);
  }
}

async function readProjectConfig(rootDir) {
  try {
    const source = await readFile(path.join(rootDir, 'project.yaml'), 'utf8');
    return { ok: true, config: parseSimpleYaml(source, { sourceName: 'project.yaml' }) };
  } catch (error) {
    return { ok: false, reason: error?.code === 'ENOENT' ? 'no project.yaml' : `project.yaml can't be read (${error?.code ?? error?.message ?? 'error'})` };
  }
}

/**
 * The installs other than the one that runs, on one line, with how to check
 * one that wasn't run (D-432 item 2), or nothing when there are none.
 */
function otherInstallLines(installs, tool) {
  const runner = installs.find((install) => install.status === 'runs');
  const others = installs.filter((install) => install !== runner);
  if (others.length === 0) return [];
  const unread = others.find((install) => install.status === 'not-read');
  return [`  Also on PATH: ${others.map(describeInstall).join('; ')}.${unread ? ` Only the ${tool} the OS runs was run; check another with its own --version (\`${unread.check ?? versionCommand(unread.path)}\`).` : ''}`];
}

function claudeLines(installs) {
  if (installs.length === 0) {
    return { ready: false, missing: `Claude Code ${DISPATCH_BUILDER_MIN_VERSION} or later on PATH`, lines: [`- Claude Code: no claude on PATH. A dispatched builder needs Claude Code ${DISPATCH_BUILDER_MIN_VERSION} or later.`] };
  }
  const first = installs.find((install) => install.status === 'runs');
  if (!first) {
    return {
      ready: false,
      missing: `Claude Code ${DISPATCH_BUILDER_MIN_VERSION} or later on PATH`,
      lines: [`- Claude Code: no claude on PATH starts: ${installs.map(describeInstall).join('; ')}. A dispatched builder needs Claude Code ${DISPATCH_BUILDER_MIN_VERSION} or later.`],
    };
  }
  const gate = checkDispatchBuilderVersion({ version: first.version });
  const runs = `${first.path} (${first.version ?? 'version unreadable'}) runs`;
  let verdict;
  if (!gate.ok) verdict = gate.message;
  else if (gate.newer) verdict = gate.message;
  else verdict = `it meets the dispatch's minimum, ${DISPATCH_BUILDER_MIN_VERSION}; the newest version checked with the dispatch is ${DISPATCH_BUILDER_NEWEST_CHECKED}.`;
  return {
    ready: gate.ok,
    missing: gate.ok ? null : `Claude Code ${DISPATCH_BUILDER_MIN_VERSION} or later first on PATH`,
    lines: [`- Claude Code: ${runs}: ${verdict}`, ...otherInstallLines(installs, 'claude')],
  };
}

function codexLines(installs, platform, supported) {
  const listed = [...(supported?.codex?.[platform] ?? [])];
  const listedText = listed.length > 0 ? `listed on ${PLATFORM_NAMES[platform] ?? platform}: ${listed.join(', ')}` : `no Codex version is listed on ${PLATFORM_NAMES[platform] ?? platform}`;
  if (installs.length === 0) {
    return {
      ready: false,
      missing: listed.length > 0 ? `Codex ${listed.join(' or ')} on PATH` : 'a listed Codex version',
      lines: [`- Codex: no codex on PATH (${listedText}). The relay's Codex reviewer needs a listed version; the package installs nothing.`],
    };
  }
  const missing = listed.length > 0 ? `Codex ${listed.join(' or ')} first on PATH` : 'a listed Codex version';
  const first = installs.find((install) => install.status === 'runs');
  if (!first) {
    // Only a lookup error is the PATH entry's to fix; a failed start is the start's own (pass 5, R5.3).
    const stopped = installs.find((install) => install.status === 'stops-search');
    const stop = !stopped ? '' : stopped.phase === 'start'
      ? ' Its start failed, which ends the OS\'s search there: the cause is the start itself, not the PATH entry.'
      : ' The OS\'s search ends at that entry and reaches no later folder: fix or remove it.';
    // After a failed start, installing another version isn't the fix, so no
    // install is advised and the missing item names the start (pass 6, R5.3).
    const startFailed = stopped?.phase === 'start';
    const fix = listed.length > 0 && !startFailed ? ` Install Codex ${listed.join(' or ')} first on PATH; the package installs nothing.` : '';
    return { ready: false, missing: startFailed ? `a codex that starts (${stopped.code})` : missing, lines: [`- Codex: no codex on PATH starts: ${installs.map(describeInstall).join('; ')} (${listedText}).${stop}${fix}`] };
  }
  const runs = `${first.path} (${first.version ?? 'version unreadable'}) runs`;
  if (first.version && listed.includes(first.version)) {
    return { ready: true, missing: null, lines: [`- Codex: ${runs}: a listed reviewer version (${listedText}).`, ...otherInstallLines(installs, 'codex')] };
  }
  const why = first.version ? 'not a listed reviewer version' : 'its version couldn\'t be read';
  // The fix lists the other installs itself, so they print once (pass 1, R1.9).
  if (listed.length > 0) {
    return { ready: false, missing, lines: [`- Codex: ${runs}: ${why} (${listedText}). ${reviewerInstallsNote({ tool: 'codex', listed, installs })}`] };
  }
  return { ready: false, missing, lines: [`- Codex: ${runs}: ${why} (${listedText}).`, ...otherInstallLines(installs, 'codex')] };
}

function reviewSettingsLines(config) {
  const raw = config?.metadata?.workflow?.review;
  const settings = resolveReviewSettings(raw);
  const mapping = Boolean(raw) && typeof raw === 'object' && !Array.isArray(raw);
  // A key's source is project.yaml when it holds a value the check accepts;
  // an invalid value falls back to the default, with resolveReviewSettings'
  // warning.
  const source = (key, used) => {
    if (!mapping || !Object.hasOwn(raw, key)) return 'the package\'s default';
    const value = typeof raw[key] === 'string' ? raw[key].trim() : raw[key];
    return value === used ? 'project.yaml' : 'the package\'s default, since project.yaml\'s value is ignored';
  };
  return [
    `- Review settings (reported, not required): check ${settings.check} (${source('check', settings.check)}), cap ${settings.roundCap} (${source('round_cap', settings.roundCap)}).`,
    ...settings.warnings.map((warning) => `  Warning: ${warning}`),
  ];
}

/**
 * Runs the readiness check. Returns `{ exitCode, text, ready, missing }`:
 * exit 0 when the dispatch can run here with the Codex reviewer, 1 otherwise.
 */
export async function runDispatchCheck(options = {}, deps = {}) {
  const env = deps.env ?? process.env;
  const platform = deps.platform ?? process.platform;
  const supported = deps.supportedReviewerVersions ?? SUPPORTED_REVIEWER_VERSIONS;
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const { rootDir, markerError } = await resolveCheckRoot(cwd, options.rootDir);
  const toolingRoot = rootDir ? await inferToolingRootForMemoryRoot(rootDir) : cwd;
  const missing = [];
  const lines = [`Dispatch readiness, read only (nothing is recorded or changed): ${rootDir ?? cwd}`];

  if (platform === 'darwin') {
    lines.push('- Platform: macOS: the dispatch runs here.');
  } else {
    const name = PLATFORM_NAMES[platform] ?? platform;
    lines.push(platform === 'linux'
      ? '- Platform: Linux: not supported yet; no Linux acceptance run is recorded.'
      : `- Platform: ${name}: not supported; the dispatch runs on macOS.`);
    missing.push('macOS');
  }

  const project = rootDir ? await readProjectConfig(rootDir) : { ok: false };
  if (project.ok) {
    lines.push(`- Memory root: ${rootDir}`);
  } else if (markerError) {
    lines.push(`- Memory root: the lane marker near ${cwd} can't be read (${markerError}). Pass --root <memory root>.`);
    missing.push('a memory root');
  } else {
    lines.push(`- Memory root: ${project.reason} at ${rootDir}. Pass --root <memory root>.`);
    missing.push('a memory root');
  }

  // A relative PATH entry, an empty one included, resolves from the folder a
  // command runs in, and a go's run starts its tools from the tooling root.
  // So from another folder (compared by real path, so one folder named
  // through two paths is the same, as pass 7's R5.1 compares it) the check
  // looks nothing up and runs nothing: it says to run it from the tooling
  // root and isn't ready. From the tooling root, or with no relative entry,
  // the tools are looked up as before. (REL8, the founder's choice: this
  // replaces PM16's lookup helper, a child Node process started in the
  // tooling root, and with it pass 7's R7.1 and R7.2.) Windows, where the
  // dispatch doesn't run, is looked up as before (pass 2, R1.3).
  const relative = platform === 'win32' ? [] : [...new Set((typeof env?.PATH === 'string' ? env.PATH.split(':') : []).filter((entry) => !entry.startsWith('/')))];
  const fromElsewhere = relative.length > 0 && (await realOrSame(cwd)) !== (await realOrSame(toolingRoot));
  if (fromElsewhere) {
    const shown = relative.map((entry) => (entry === '' ? 'an empty one, the current folder' : entry)).join(', ');
    lines.push(`- Claude Code and Codex: not looked up, and nothing was run. PATH has relative entries (${shown}), and a relative entry, an empty one included, resolves from the folder a command runs in: this check runs in ${cwd}, but a go's run starts its tools from the tooling root, ${toolingRoot}. Run the check from ${toolingRoot}, and give the go from there too.`);
    missing.push(`a check run from the tooling root, ${toolingRoot}, since PATH has relative entries`);
  } else {
    // The tools are looked up, and the one that runs is run, from the
    // tooling root, where the dispatch's runner and its builder and reviewer
    // turns start (pass 2, R2.3). On Windows the search uses Windows' names
    // and `;`, and the tool lines still print (pass 2, R1.3).
    const lookup = { env, cwd: toolingRoot, platform: platform === 'win32' ? 'win32' : 'posix' };
    const [claudeInstalls, codexInstalls] = await Promise.all([readToolInstalls('claude', lookup), readToolInstalls('codex', lookup)]);
    const claude = claudeLines(claudeInstalls);
    lines.push(...claude.lines);
    if (!claude.ready) missing.push(claude.missing);
    const codex = codexLines(codexInstalls, platform, supported);
    lines.push(...codex.lines);
    if (!codex.ready) missing.push(codex.missing);
  }

  const rules = dispatchAskRules();
  const askRules = await reportAskRules({ rules, env, toolingRoot });
  lines.push('- Ask rules (reported, not required), read only from each file\'s permissions.ask list:');
  lines.push(...renderAskRulesReport(askRules, rules, { prefix: '  - ' }));

  if (project.ok) lines.push(...reviewSettingsLines(project.config));

  const ready = missing.length === 0;
  lines.push(ready
    ? 'Ready: the dispatch can run here with the Codex reviewer.'
    : `Not ready: missing ${missing.join('; ')}.`);
  return { exitCode: ready ? 0 : 1, ready, missing, text: `${lines.join('\n')}\n` };
}
