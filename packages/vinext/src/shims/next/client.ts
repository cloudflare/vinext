/**
 * Public `next/client` (packages/next/client.js → dist/client/index).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/next-client`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 *
 * The entry is CommonJS without a default export, so an ESM import's
 * default is its `module.exports`: the object of these exports
 * (test/e2e/app-dir/app-esm-js/index.test.ts:61, "default namespace-default").
 */

import { emitter, hydrate, initialize, router, version } from "../next-client.js";

export { emitter, hydrate, initialize, router, version };

// `router` is a getter, like the compiled module's exports: Next.js assigns
// it during hydration (shims/next-client.ts).
export default {
  emitter,
  hydrate,
  initialize,
  get router() {
    return router;
  },
  version,
};
