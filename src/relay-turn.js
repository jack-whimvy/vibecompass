import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { inspectProcessGroup, markedProcessesLeft, processStartTime } from './relay-state.js';

// One agent turn in its own process group (D-419 item 10), shared by the
// review relay and the dispatch (D-425 item 11).

export const GROUP_POLL_MS = 250;
export const KILL_GRACE_MS = 5000;
// After SIGKILL, how long a group may take to disappear before it counts as
// uncertain and stays reserved.
export const GROUP_SETTLE_MS = 5000;
// Once the group is gone, how long its output may take to reach the relay
// before the relay closes a pipe something outside the group still holds.
export const DRAIN_MS = 2000;

/** A turn's limit in words: "45 minutes", or seconds for a limit under a minute. */
export function formatMinutes(ms) {
  if (ms < 60_000) {
    const seconds = Math.max(1, Math.round(ms / 1000));
    return `${seconds} second${seconds === 1 ? '' : 's'}`;
  }
  const minutes = Math.round(ms / 60_000);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

/**
 * Runs one turn in its own process group (D-419 item 10): the tool starts
 * with stdin open and the prompt unsent; `onSpawned` records its identity;
 * then the prompt is sent and stdin closed. The turn runs until every process
 * in the group has exited and, with `marker` ({ variable, value }), no process
 * outside the group carries the turn's marker (D-426): one still there a kill
 * grace after the group ended is returned in `outside`, gets no signal, and
 * leaves `groupEnded` false. `onLine` may return a reason to end the group.
 * `deliver`, when given, makes the last check before the prompt: it is called
 * with `send` and returns null once it has sent the prompt, or the reason it
 * withheld it, and stdin then closes empty.
 */
export async function runTurn({ command, args, cwd, env, input, timeoutMs, table, onSpawned, deliver = null, onLine = () => null, logPath, active, marker = null, killGraceMs = KILL_GRACE_MS, settleMs = GROUP_SETTLE_MS, drainMs = DRAIN_MS }) {
  let child;
  try {
    child = spawn(command, args, { cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    return { spawnError: error instanceof Error ? error.message : String(error) };
  }
  // Every listener is attached before the first await, so no event is missed.
  // The turn follows the process's exit and its group, never the pipes: a
  // helper that left the group can hold stdout open long after both.
  let exitInfo = null;
  const exited = once(child, 'exit').then(([code, signal]) => {
    exitInfo = { code, signal };
  }).catch(() => {
    exitInfo = { code: null, signal: null };
  });
  let pipesClosed = false;
  const closed = once(child, 'close').then(() => {
    pipesClosed = true;
  }).catch(() => {
    pipesClosed = true;
  });
  const spawned = Promise.race([
    once(child, 'spawn').then(() => null),
    once(child, 'error').then(([error]) => error),
  ]);
  let aborted = null;
  let timedOut = false;
  let pgid = null;
  let terminatedAt = null;
  let killTimer = null;
  // Once the group is seen gone, its id is never signaled again: a new group
  // may hold it by then, while the turn waits on processes outside it.
  let groupGone = false;
  // Ending the group: SIGTERM now, SIGKILL after the grace period. The kill
  // timer is tracked, keeps the process alive until it fires, and is cleared
  // once the whole group is gone.
  const endGroup = () => {
    if (pgid === null || terminatedAt !== null || groupGone) return;
    terminatedAt = Date.now();
    table.killGroup(pgid, 'SIGTERM');
    killTimer = setTimeout(() => {
      killTimer = null;
      table.killGroup(pgid, 'SIGKILL');
    }, killGraceMs);
  };
  const stdoutLines = [];
  const stderrChunks = [];
  const reader = createInterface({ input: child.stdout });
  reader.on('line', (line) => {
    stdoutLines.push(line);
    if (logPath) appendFile(logPath, `${line}\n`).catch(() => {});
    if (!aborted) {
      const reason = onLine(line);
      if (reason) {
        aborted = reason;
        endGroup();
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    if (stderrChunks.join('').length < 16_384) stderrChunks.push(chunk);
  });
  child.stdin.on('error', () => {});

  const spawnError = await spawned;
  if (spawnError) {
    return { spawnError: spawnError.code === 'ENOENT' ? `${command} wasn't found on PATH` : spawnError.message };
  }
  const pid = child.pid;
  pgid = pid;
  // Ctrl-C from here on ends this group.
  active.group = { pgid, kill: (signal) => (groupGone ? false : table.killGroup(pgid, signal)), terminate: endGroup };
  const timer = setTimeout(() => {
    timedOut = true;
    endGroup();
  }, timeoutMs);
  timer.unref();
  // The tool waits with stdin open and the prompt unsent while its identity is recorded.
  const startedAt = await processStartTime(table, pid).catch(() => null);
  let recordError = null;
  try {
    await onSpawned({ pid, pgid, startedAt });
  } catch (error) {
    recordError = error instanceof Error ? error.message : String(error);
  }
  // The prompt goes out only to a recorded process that nothing has begun to
  // stop: not after Ctrl-C, a timeout, or the relay's own end of the turn,
  // any of which may have come while the identity was being recorded, and
  // not when the caller's last check withholds it.
  let promptSent = false;
  let withheld = null;
  let deliverError = null;
  const canSend = () => !recordError && !active.interrupted && terminatedAt === null;
  const send = () => {
    if (!canSend()) return false;
    child.stdin.end(input);
    promptSent = true;
    return true;
  };
  if (canSend()) {
    if (deliver) {
      // A reason not to send is a change the check saw; a check that failed
      // (the lock or a read) is an error, never a reason to try again.
      try {
        withheld = await deliver(send);
      } catch (error) {
        deliverError = error instanceof Error ? error.message : String(error);
      }
      if (promptSent) withheld = null;
    } else {
      send();
    }
  }
  if (!promptSent) {
    // Stdin closes empty, and the group is ended.
    child.stdin.end();
    endGroup();
  }

  // A tool's own child can outlive it: the turn runs until its process has
  // exited and its whole group is gone. A group being ended gets SIGKILL after
  // the grace period; one still there after that is uncertain, and the caller
  // keeps it reserved. A command the tool ran in a group of its own carries
  // the turn's marker: after the group ends, such processes get the grace
  // period to go, and no signal (D-426).
  let groupEnded = false;
  let outside = null;
  let outsideSince = null;
  for (;;) {
    if (exitInfo) {
      const group = groupGone ? { state: 'ended' } : await inspectProcessGroup(table, { pgid, pid, startedAt });
      if (group.state === 'ended') {
        groupGone = true;
        if (killTimer) {
          clearTimeout(killTimer);
          killTimer = null;
        }
        outside = marker ? await markedProcessesLeft(table, marker.value, marker.variable) : null;
        if (!outside) {
          groupEnded = true;
          break;
        }
        outsideSince ??= Date.now();
        if (Date.now() - outsideSince > killGraceMs) break;
      }
    }
    if (terminatedAt !== null && Date.now() - terminatedAt > killGraceMs + settleMs) break;
    // Before the exit, the wait ends at the exit or the next poll; after it,
    // the group is read once per poll interval.
    const poll = new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS));
    await (exitInfo ? poll : Promise.race([exited, poll]));
  }
  clearTimeout(timer);
  if (groupGone && killTimer) {
    clearTimeout(killTimer);
    killTimer = null;
  }
  // What the group wrote is read to the end, for a bounded time: a pipe still
  // held by a process outside the group is closed on the relay's side.
  if (!pipesClosed) {
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, drainMs))]);
  }
  if (!pipesClosed) {
    reader.close();
    child.stdout.destroy();
    child.stderr.destroy();
  }
  active.group = null;
  return { code: exitInfo?.code ?? null, signal: exitInfo?.signal ?? null, stdout: stdoutLines.join('\n'), stderr: stderrChunks.join('').trim(), timedOut, aborted, interrupted: active.interrupted, recordError, promptSent, withheld, deliverError, groupEnded, outside: groupEnded ? null : outside, pipesHeld: !pipesClosed, pid, pgid, startedAt };
}
