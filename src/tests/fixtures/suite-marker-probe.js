// Run by push-block.test.js, never by the suite's glob. It passes only when
// this nested test process carries the suite marker the test that started it
// has (or none, when that test has none), so a process a nested test leaves
// running is one the outer suite's runner still looks for (pass 1, R1.2).
import assert from 'node:assert/strict';
import test from 'node:test';

test('a nested run carries the outer suite\'s marker, and the code under it sees no relayed turn', () => {
  assert.equal(process.env.VIBECOMPASS_TEST_SUITE ?? '', process.env.EXPECTED_TEST_SUITE ?? '');
  assert.equal(process.env.VIBECOMPASS_RELAY_TURN, undefined, 'the runner\'s preload drops the relayed turn\'s token from the code under test');
});
