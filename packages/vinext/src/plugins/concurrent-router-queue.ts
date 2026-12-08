/**
 * `experimental.concurrentRouterQueue`: in the browser bundle, resolve the App
 * Router's queue seam (shims/internal/app-router-queue) to its concurrent side
 * (shims/internal/app-router-queue-concurrent), whose operations all throw.
 *
 * Next.js 16.4.6 does the same swap at the bundler level, on the resolved
 * paths of its navigator and app-call-server modules
 * (build/create-compiler-aliases.ts:205-221), so the sequential side is not
 * bundled at all. The server environments keep the sequential seam, as Next.js's
 * pre-compiled server runtime does: only the browser copy's operations run.
 */
import type { Plugin } from "vite";

const SEAM_SOURCE_RE = /(?:^|[/\\])app-router-queue(?:\.js|\.ts)?$/;
const SEAM_RESOLVED_RE = /([/\\]shims[/\\]internal[/\\])app-router-queue\.(js|ts)$/;

/** The concurrent side's file for a resolved sequential seam path, or null. */
export function toConcurrentRouterQueueId(resolvedId: string): string | null {
  if (!SEAM_RESOLVED_RE.test(resolvedId)) return null;
  return resolvedId.replace(SEAM_RESOLVED_RE, "$1app-router-queue-concurrent.$2");
}

export function createConcurrentRouterQueuePlugin(isEnabled: () => boolean): Plugin {
  return {
    name: "vinext:concurrent-router-queue",
    enforce: "pre",
    resolveId: {
      filter: { id: SEAM_SOURCE_RE },
      async handler(source, importer, options) {
        if (!isEnabled() || this.environment?.name !== "client") return null;
        const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
        if (!resolved || resolved.external) return null;
        const concurrentId = toConcurrentRouterQueueId(resolved.id);
        return concurrentId === null ? null : { ...resolved, id: concurrentId };
      },
    },
  };
}
