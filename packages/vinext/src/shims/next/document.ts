/**
 * Public `next/document` (packages/next/document.js → dist/pages/_document).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/document`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 */

export { default, Head, Html, Main, NextScript } from "../document.js";
