/**
 * Public `next/headers` (packages/next/headers.js).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/headers`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 *
 * The entry is CommonJS without a default export, so an ESM import's
 * default is its `module.exports`: the object of these exports
 * (test/e2e/app-dir/app-esm-js/index.test.ts:61, "default namespace-default").
 * The react-server layer reads the same: packages/next/headers.js is a
 * hand-written CommonJS object (`module.exports.cookies = ...`), so a
 * Server Component's namespace has a default and `require("next/headers")`
 * carries the three names without one (index.test.ts:115,
 * "headers": "namespace-default").
 */

import { cookies, draftMode, headers } from "../headers.js";

export { cookies, draftMode, headers };

export default { cookies, draftMode, headers };
