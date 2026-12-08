/**
 * Public `next/og` (packages/next/og.js → dist/server/og/image-response).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/og`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 *
 * The entry is CommonJS without a default export, so an ESM import's
 * default is its `module.exports`: the object of these exports
 * (test/e2e/app-dir/app-esm-js/index.test.ts:61, "default namespace-default").
 */

import { ImageResponse } from "../og.js";

export { ImageResponse };

export default { ImageResponse };
