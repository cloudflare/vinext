/**
 * Public `next/script` in the react-server layer.
 *
 * dist/api/script re-exports dist/client/script, a "use client" module, with
 * `export *`. In the react-server layer that module is a client reference
 * whose names `export *` cannot list, so only the explicit default survives
 * (test/e2e/app-dir/app-esm-js/index.test.ts:115,
 * "absent-markers:handleClientScriptLoad,initScriptLoader").
 * See shims/next/navigation.ts.
 */

export { default } from "../script.js";
