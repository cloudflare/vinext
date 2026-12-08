/**
 * Public `next/dynamic` in the react-server layer.
 *
 * The App Router aliases the entry to dist/api/app-dynamic
 * (packages/next/src/build/create-compiler-aliases.ts:308), whose only
 * export is the default `dynamic`: no `noSSR`
 * (test/e2e/app-dir/app-esm-js/index.test.ts:115, "absent-markers:noSSR").
 * See shims/next/navigation.ts.
 */

export { default } from "../dynamic.js";
