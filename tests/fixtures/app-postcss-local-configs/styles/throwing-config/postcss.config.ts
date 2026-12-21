// A valid TypeScript config that fails while it runs. Node loads it natively.
// No stylesheet of the app uses it: the test compiles one here to check that
// the config runs once and that its own error is reported.
const state: { __postcssConfigRuns?: number } = globalThis;
state.__postcssConfigRuns = (state.__postcssConfigRuns ?? 0) + 1;
throw new Error("postcss config failed while running");
