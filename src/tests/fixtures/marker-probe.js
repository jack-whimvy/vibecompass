// Run by run-tests.test.js, never by the suite's glob: it passes only when
// the builder turn's markers are absent and other variables are kept.
import assert from 'node:assert/strict';
import test from 'node:test';

test('the test process carries no builder turn marker', () => {
  assert.equal(process.env.VIBECOMPASS_DISPATCH_TURN, undefined);
  assert.equal(process.env.VIBECOMPASS_RELAY_TURN, undefined);
  assert.equal(process.env.VIBECOMPASS_RELAY_TURN_ID, 'kept');
  assert.equal(process.env.VIBECOMPASS_LANE_ID, 'kept');
});
