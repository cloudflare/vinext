// next.config options vinext supports that the vendored Next.js declarations
// don't have yet. With Next.js installed, next-shims-next-augmentations-vinext.d.ts
// adds the same options to its own declarations.
import "./upstream/dist/server/config-shared";

declare module "./upstream/dist/server/config-shared" {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- module augmentation requires interface merging
  interface ExperimentalConfig {
    /**
     * Seconds before a `'use cache'` fill is considered stalled. Defaults to
     * 90% of `staticPageGenerationTimeout`. In prerender it's clamped to that
     * ceiling so errors surface before the build worker kills the page.
     *
     * From Next.js canary: packages/next/src/server/config-shared.ts
     */
    useCacheTimeout?: number;
    /**
     * Resolves App Router metadata and viewport on their own for each
     * parallel-route branch, and heads the document with one selected branch.
     *
     * From Next.js canary: packages/next/src/server/config-shared.ts
     */
    parallelRouteMetadata?: boolean;
  }
}
