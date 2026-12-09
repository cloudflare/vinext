/**
 * Public `next/head` in the react-server layer.
 *
 * The App Router aliases the entry to dist/client/components/noop-head
 * (packages/next/src/build/create-compiler-aliases.ts:307), whose only
 * export is the default component: no `defaultHead`. See
 * shims/next/navigation.ts.
 */

export { default } from "../head.js";
