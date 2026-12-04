// Run by run-tests.test.js, never by the suite's glob. It passes only when
// the code under test sees no builder turn marker, other variables are kept,
// and the process table still shows this process carrying the dispatched
// turn's marker, where the dispatch looks for a turn's processes (pass 1,
// R1.1).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createProcessTable, markedProcessesLeft } from '../../relay-state.js';

test('the code sees no marker, and the process table still finds this process by it', async () => {
  assert.equal(process.env.VIBECOMPASS_DISPATCH_TURN, undefined);
  assert.equal(process.env.VIBECOMPASS_RELAY_TURN, undefined);
  assert.equal(process.env.VIBECOMPASS_RELAY_TURN_ID, 'kept');
  assert.equal(process.env.VIBECOMPASS_LANE_ID, 'kept');
  const found = await markedProcessesLeft(createProcessTable(), process.env.MARKER_PROBE_VALUE, 'VIBECOMPASS_DISPATCH_TURN');
  assert.ok(found, 'some process carries the marker');
  const pids = found.processes.map((row) => Number(row.pid));
  assert.ok(pids.includes(process.pid), `this worker (${process.pid}) is among them: ${pids.join(', ')}`);
  assert.ok(pids.includes(process.ppid), `its node --test parent (${process.ppid}) is among them`);
});
