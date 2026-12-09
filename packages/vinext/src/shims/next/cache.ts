/**
 * Public `next/cache` (packages/next/cache.js).
 *
 * Only the names Next.js 16.4.6's entry exports at runtime. vinext's own
 * modules import the full shim (`vinext/shims/cache`) for its internals;
 * see shims/next/navigation.ts for why `next/*` resolves to these facades.
 *
 * The entry is CommonJS without a default export, so an ESM import's
 * default is its `module.exports`: the object of these exports
 * (test/e2e/app-dir/app-esm-js/index.test.ts:61, "default namespace-default").
 */

import {
  cacheLife,
  cacheTag,
  io,
  navigation,
  prefetch,
  refresh,
  revalidatePath,
  revalidateTag,
  unstable_cache,
  unstable_cacheLife,
  unstable_cacheTag,
  unstable_noStore,
  updateTag,
} from "../cache.js";

export {
  cacheLife,
  cacheTag,
  io,
  navigation,
  prefetch,
  refresh,
  revalidatePath,
  revalidateTag,
  unstable_cache,
  unstable_cacheLife,
  unstable_cacheTag,
  unstable_noStore,
  updateTag,
};

export default {
  cacheLife,
  cacheTag,
  io,
  navigation,
  prefetch,
  refresh,
  revalidatePath,
  revalidateTag,
  unstable_cache,
  unstable_cacheLife,
  unstable_cacheTag,
  unstable_noStore,
  updateTag,
};
