#!/usr/bin/env node
// The detached process of a dispatched run (D-425 item 2). A go command
// starts it with the memory root, the lane id, the run id, and the run's lock
// token, then hands it the dispatch lock and writes one line, "go", on its
// stdin. Without that line it exits and starts nothing. Its output goes to the
// run's scratch, never to the command that started it.
import { runDispatchedRun } from './dispatch.js';

const [rootDir, laneId, runId, token, lockHome] = process.argv.slice(2);

async function readHandOver() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

// Detached from the terminal and the conversation that started it: a hangup
// there doesn't end the run.
process.on('SIGHUP', () => {});

const handOver = await readHandOver();
if (handOver.trim() !== 'go' || !rootDir || !laneId || !runId || !token) {
  process.stdout.write(`${new Date().toISOString()} run ${runId ?? '?'}: no hand-over from the go command; nothing was started.\n`);
  process.exitCode = 1;
} else {
  process.exitCode = await runDispatchedRun({ rootDir, laneId, runId, token, lockHome: lockHome || null });
}
