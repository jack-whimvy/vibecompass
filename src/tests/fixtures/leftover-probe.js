// Run by run-tests.test.js, never by the suite's glob. Its test starts a
// detached child with the default environment, as a test helper might, which
// outlives the worker by LEFTOVER_PROBE_MS, writes the child's id to
// LEFTOVER_PROBE_PID_FILE, and ends (pass 2, R1.1).
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import test from 'node:test';

test('a test that leaves a detached child behind', () => {
  const lifetime = Number(process.env.LEFTOVER_PROBE_MS) || 3000;
  const child = spawn(process.execPath, ['-e', `setTimeout(() => {}, ${lifetime})`], { detached: true, stdio: 'ignore' });
  child.unref();
  writeFileSync(process.env.LEFTOVER_PROBE_PID_FILE, String(child.pid));
});
