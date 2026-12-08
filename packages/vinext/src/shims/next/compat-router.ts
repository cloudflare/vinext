/**
 * Public `next/compat/router` (packages/next/compat/router.js → dist/client/compat/router).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/compat-router`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 *
 * The entry is CommonJS without a default export, so an ESM import's
 * default is its `module.exports`: the object of these exports
 * (test/e2e/app-dir/app-esm-js/index.test.ts:61, "default namespace-default").
 */

import { useRouter } from "../compat-router.js";

export { useRouter };

export default { useRouter };
