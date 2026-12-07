import { spawn } from 'node:child_process';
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

const ADAPTERS_URL = new URL('./relay-adapters.js', import.meta.url).href;

/** An environment for starting the helper itself: no `NODE_*` setting, so nothing the project sets (a `NODE_OPTIONS` preload) runs in it (pass 7, R7.1). */
function helperStartEnv(env) {
  const clean = {};
  for (const [name, value] of Object.entries(env ?? {})) {
    if (!name.toUpperCase().startsWith('NODE_')) clean[name] = value;
  }
  return clean;
}

/**
 * The installs of a tool as a process whose folder is `cwd` finds them: the
 * walk runs in a child Node process started there. The child starts with no
 * `NODE_*` setting (pass 7, R7.1), gets the full environment for the tool
 * probes on its stdin, and returns its result on a channel of its own, file
 * descriptor 3, so nothing printed elsewhere can spoil it (R7.2). Resolves
 * `{ ok, installs }`, or `{ ok: false, reason }` when the child fails; the
 * caller never runs the walk again then, since the child may have started a
 * tool (R7.2).
 */
export function installsFromFolder(command, { env, cwd, platform, nodePath = process.execPath }) {
  return new Promise((resolve) => {
    const script = `import { readFileSync, writeSync } from 'node:fs'; const m = await import(${JSON.stringify(ADAPTERS_URL)}); const env = JSON.parse(readFileSync(0, 'utf8')); const out = Buffer.from(JSON.stringify(await m.readToolInstalls(${JSON.stringify(command)}, { env, platform: ${JSON.stringify(platform)} }))); for (let at = 0; at < out.length;) at += writeSync(3, out, at);`;
    let child;
    try {
      child = spawn(nodePath, ['--input-type=module', '-e', script], { cwd, env: helperStartEnv(env), stdio: ['pipe', 'ignore', 'ignore', 'pipe'] });
    } catch (error) {
      resolve({ ok: false, reason: error?.code ?? 'the helper didn\'t start' });
      return;
    }
    let out = '';
    child.stdio[3].setEncoding('utf8');
    child.stdio[3].on('data', (chunk) => {
      out += chunk;
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(env ?? {}));
    child.on('error', (error) => resolve({ ok: false, reason: error?.code ?? 'the helper didn\'t start' }));
    child.on('close', (code) => {
      try {
        const installs = JSON.parse(out);
        resolve(code === 0 && Array.isArray(installs) ? { ok: true, installs } : { ok: false, reason: `the helper ended with ${code}` });
      } catch {
        resolve({ ok: false, reason: 'the helper returned no result' });
      }
    });
  });
}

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

/** The line for a tool whose lookup from the tooling root failed (pass 7, R7.2). */
function lookupFailedLine(name, install) {
  return `- ${name}: couldn't be looked up from the tooling root, ${install.path} (${install.reason}); nothing was run again here.`;
}

function claudeLines(installs) {
  if (installs[0]?.status === 'lookup-failed') {
    return { ready: false, missing: 'Claude Code\'s lookup', lines: [lookupFailedLine('Claude Code', installs[0])] };
  }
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
  if (installs[0]?.status === 'lookup-failed') {
    return { ready: false, missing: 'Codex\'s lookup', lines: [lookupFailedLine('Codex', installs[0])] };
  }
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

  // The tools are looked up, and the one that runs is run, from the tooling
  // root, where the dispatch's runner and its builder and reviewer turns
  // start, so a relative PATH entry names the same folder for both (pass 2,
  // R2.3). On Windows the search uses Windows' names and `;`, and the tool
  // lines still print (pass 2, R1.3).
  const lookup = { env, cwd: toolingRoot, platform: platform === 'win32' ? 'win32' : 'posix' };
  // A relative entry is looked up as written only from the process's own
  // folder, so from another folder the walk runs in a short child process
  // whose folder is the tooling root, as the dispatch's runner's is, rather
  // than through a longer absolute path (pass 6, R5.1).
  const relativeEntries = platform !== 'win32' && typeof env?.PATH === 'string' && env.PATH.split(':').some((entry) => !entry.startsWith('/'));
  const elsewhere = relativeEntries && (await realOrSame(toolingRoot)) !== (await realOrSame(process.cwd()));
  // A helper that fails is reported, never followed by a second walk here,
  // since it may already have started a tool (pass 7, R7.2).
  const walk = (command) => (elsewhere
    ? installsFromFolder(command, { ...lookup, ...(deps.helperNodePath ? { nodePath: deps.helperNodePath } : {}) }).then((found) => (found.ok ? found.installs : [{ path: toolingRoot, status: 'lookup-failed', reason: found.reason, version: null }]))
    : readToolInstalls(command, lookup));
  const [claudeInstalls, codexInstalls] = await Promise.all([walk('claude'), walk('codex')]);
  const claude = claudeLines(claudeInstalls);
  lines.push(...claude.lines);
  if (!claude.ready) missing.push(claude.missing);
  const codex = codexLines(codexInstalls, platform, supported);
  lines.push(...codex.lines);
  if (!codex.ready) missing.push(codex.missing);
  // A go looks its own tools up from the folder it is given in, before its
  // run starts them from the tooling root, so a relative PATH entry read from
  // another folder can name other files (pass 3, R2.3).
  const relative = platform === 'win32' ? [] : (typeof env?.PATH === 'string' ? env.PATH.split(':') : []).filter((entry) => !entry.startsWith('/'));
  const fromElsewhere = relative.length > 0 && (await realOrSame(cwd)) !== (await realOrSame(toolingRoot));
  if (fromElsewhere) {
    lines.push(`- PATH has relative entries (${relative.map((entry) => (entry === '' ? 'an empty one, the current folder' : entry)).join(', ')}): they were read from the tooling root, ${toolingRoot}, where the dispatch starts its tools, but a go looks its tools up from the folder it is given in, so give the go from ${toolingRoot}.`);
  }

  const rules = dispatchAskRules();
  const askRules = await reportAskRules({ rules, env, toolingRoot });
  lines.push('- Ask rules (reported, not required), read only from each file\'s permissions.ask list:');
  lines.push(...renderAskRulesReport(askRules, rules, { prefix: '  - ' }));

  if (project.ok) lines.push(...reviewSettingsLines(project.config));

  const ready = missing.length === 0;
  lines.push(ready
    ? `Ready: the dispatch can run here with the Codex reviewer${fromElsewhere ? `, with its go given from ${toolingRoot}` : ''}.`
    : `Not ready: missing ${missing.join('; ')}.`);
  return { exitCode: ready ? 0 : 1, ready, missing, text: `${lines.join('\n')}\n` };
}
