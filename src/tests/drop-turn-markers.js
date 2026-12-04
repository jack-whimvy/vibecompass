// Preloaded by `npm test` (run-tests.js) into `node --test` and each test
// worker: the builder turn's markers leave this process's `process.env`, so
// the package code under test and any process a test starts run as from an
// ordinary shell. The process's own environment, as the process table shows
// it, keeps them, so the dispatch still finds the suite's processes as the
// turn's (pass 1, R1.1).
for (const name of ['VIBECOMPASS_DISPATCH_TURN', 'VIBECOMPASS_RELAY_TURN']) delete process.env[name];
