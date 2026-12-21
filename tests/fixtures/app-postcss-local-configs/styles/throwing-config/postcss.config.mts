// A valid TypeScript config that has a side effect, imports a module Node's
// type stripping rejects (an enum), and then fails. No stylesheet of the app
// uses it: the test compiles one here to check that the config runs once and
// that its own error is reported.
const state: { __postcssConfigRuns?: number } = globalThis;
state.__postcssConfigRuns = (state.__postcssConfigRuns ?? 0) + 1;
await import("./enum.ts");
throw new Error("postcss config failed while running");
