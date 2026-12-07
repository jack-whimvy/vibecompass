import { constants as fsConstants } from 'node:fs';
import { open } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** The largest settings file the report reads. */
export const MAX_SETTINGS_BYTES = 1024 * 1024;

// D-431 item 3: which of the owner's Claude Code settings files already hold
// the ask rules `dispatch ask-rules` prints. Read only: each file's
// `permissions.ask` list and nothing else; no other key or value is kept or
// printed, nothing is written, and what is read never decides what a go, the
// relay, or the readiness check does.

/**
 * The three files a report covers: the user's settings (in
 * `CLAUDE_CONFIG_DIR` when set, which moves Claude Code's own settings
 * there, else `~/.claude`), and the project's shared and local settings in
 * the tooling root, where a dispatched builder runs.
 */
export function claudeSettingsFiles({ env = process.env, toolingRoot }) {
  const configDir = typeof env?.CLAUDE_CONFIG_DIR === 'string' && env.CLAUDE_CONFIG_DIR.trim() !== ''
    ? path.resolve(env.CLAUDE_CONFIG_DIR)
    : path.join(homeOf(env), '.claude');
  return [
    { scope: 'user', label: 'user settings', path: path.join(configDir, 'settings.json') },
    { scope: 'project', label: 'project settings', path: path.join(toolingRoot, '.claude', 'settings.json') },
    { scope: 'local', label: 'local project settings', path: path.join(toolingRoot, '.claude', 'settings.local.json') },
  ];
}

function homeOf(env) {
  if (typeof env?.HOME === 'string' && env.HOME.trim() !== '') return env.HOME;
  try {
    return os.userInfo().homedir;
  } catch {
    return os.homedir();
  }
}

/**
 * One file's ask list: `{ state: 'read', ask }`, `{ state: 'missing' }`, or
 * `{ state: 'unreadable', reason }`, where the reason says why without any of
 * the file's content.
 */
export async function readAskList(filePath) {
  // One non-blocking open, then only a regular file of at most
  // MAX_SETTINGS_BYTES is read, so a pipe or a device in the file's place
  // can't hold the command (pass 1, R1.7).
  let handle;
  try {
    handle = await open(filePath, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { state: 'missing' };
    if (error?.code === 'EACCES' || error?.code === 'EPERM') return { state: 'unreadable', reason: 'not permitted' };
    return { state: 'unreadable', reason: error?.code ?? 'read failed' };
  }
  let text;
  try {
    const info = await handle.stat();
    if (info.isDirectory()) return { state: 'unreadable', reason: 'a folder, not a file' };
    if (!info.isFile()) return { state: 'unreadable', reason: 'not a regular file' };
    if (info.size > MAX_SETTINGS_BYTES) return { state: 'unreadable', reason: `over ${MAX_SETTINGS_BYTES / 1024 / 1024} MiB` };
    const buffer = Buffer.alloc(info.size);
    let filled = 0;
    while (filled < info.size) {
      const { bytesRead } = await handle.read(buffer, filled, info.size - filled, filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    text = buffer.subarray(0, filled).toString('utf8');
  } catch (error) {
    if (error?.code === 'EISDIR') return { state: 'unreadable', reason: 'a folder, not a file' };
    return { state: 'unreadable', reason: error?.code ?? 'read failed' };
  } finally {
    await handle.close();
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { state: 'unreadable', reason: 'not JSON' };
  }
  const ask = parsed && typeof parsed === 'object' && parsed.permissions && typeof parsed.permissions === 'object' && Array.isArray(parsed.permissions.ask)
    ? parsed.permissions.ask.filter((rule) => typeof rule === 'string')
    : [];
  return { state: 'read', ask };
}

/** For each file, which of `rules` it holds, matched by exact text. */
export async function reportAskRules({ rules, env = process.env, toolingRoot }) {
  const files = claudeSettingsFiles({ env, toolingRoot });
  return Promise.all(files.map(async (file) => {
    const read = await readAskList(file.path);
    if (read.state !== 'read') return { ...file, state: read.state, reason: read.reason ?? null, present: [], missing: [...rules] };
    const held = new Set(read.ask);
    return { ...file, state: 'read', reason: null, present: rules.filter((rule) => held.has(rule)), missing: rules.filter((rule) => !held.has(rule)) };
  }));
}

/** "all six", "none of the six", "missing 2 of the six: …", "not there", or "can't be read (…)". */
export function describeAskRulesEntry(entry, rules) {
  const count = numberWord(rules.length);
  if (entry.state === 'missing') return 'not there';
  if (entry.state === 'unreadable') return `can't be read (${entry.reason})`;
  if (entry.missing.length === 0) return `all ${count}`;
  if (entry.present.length === 0) return `none of the ${count}`;
  return `missing ${entry.missing.length} of the ${count}: ${entry.missing.join(', ')}`;
}

/** The report's lines, each starting with `prefix`. */
export function renderAskRulesReport(entries, rules, { prefix = '- ' } = {}) {
  return [
    ...entries.map((entry) => `${prefix}${entry.label}, ${entry.path}: ${describeAskRulesEntry(entry, rules)}`),
    `${prefix}Managed settings and a --settings file aren't read, so a rule there isn't shown; a rule is matched by its exact text.`,
  ];
}

function numberWord(count) {
  return ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'][count] ?? String(count);
}
