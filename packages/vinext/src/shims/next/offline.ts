/**
 * Public `next/offline` (packages/next/offline.js →
 * dist/client/components/use-offline).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/offline`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 *
 * The entry is CommonJS without a default export, so an ESM import's
 * default is its `module.exports`: the object of these exports
 * (test/e2e/app-dir/app-esm-js/index.test.ts:61, "default namespace-default").
 */

// The shim is a client module, so the facade is one too: a Server Component's
// bare `next/*` import then reaches the client boundary directly, and
// @vitejs/plugin-rsc references it by that specifier.
"use client";

import {
  OfflineProvider,
  dispatchOfflineChange,
  useOffline,
} from "../internal/offline-provider.js";

export { OfflineProvider, dispatchOfflineChange, useOffline };

export default { OfflineProvider, dispatchOfflineChange, useOffline };
