/**
 * Public `next/web-vitals` (packages/next/web-vitals.js → dist/client/web-vitals).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/web-vitals`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 *
 * The entry is CommonJS without a default export, so an ESM import's
 * default is its `module.exports`: the object of these exports
 * (test/e2e/app-dir/app-esm-js/index.test.ts:61, "default namespace-default").
 */

import { useReportWebVitals } from "../web-vitals.js";

export { useReportWebVitals };

export default { useReportWebVitals };
