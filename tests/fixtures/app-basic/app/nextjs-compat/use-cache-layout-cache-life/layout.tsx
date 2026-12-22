"use cache";

import type { ReactNode } from "react";
import { cacheLife, cacheTag } from "next/cache";

// A file-level "use cache" layout. Vinext renders its default export uncached,
// so these calls must not throw as outside a cache scope.
export default async function UseCacheLayoutCacheLife({ children }: { children: ReactNode }) {
  cacheLife("hours");
  cacheTag("nextjs-compat-use-cache-layout");
  return <section id="use-cache-layout">{children}</section>;
}
