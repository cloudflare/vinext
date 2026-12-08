/**
 * Runs the dev `"use cache"` deadlock probe for an App Router dev server whose
 * RSC environment runs in this Node process. See
 * `shims/internal/use-cache-probe.ts` for what the probe decides.
 *
 * Each probe gets its own ModuleRunner, so the cache function's module, and
 * everything it imports, is evaluated again with empty module-scoped state.
 * Next.js's pool spawns a fresh worker after each HMR update for the same
 * reason; a runner per probe never reuses stale modules. Probes run only
 * after a fill has been idle for ten seconds, so the cost of a new module
 * graph is paid rarely.
 */
import type { DevEnvironment } from "vite";
import { createDirectRunner } from "./dev-module-runner.js";
import type { UseCacheProbe, UseCacheProbeRequest } from "vinext/shims/internal/use-cache-probe";

type ProbeEntryModule = {
  runUseCacheProbe: (fn: unknown, request: UseCacheProbeRequest) => Promise<boolean>;
};

function splitReferenceId(referenceId: string): { moduleId: string; exportName: string } | null {
  const hash = referenceId.lastIndexOf("#");
  if (hash <= 0 || hash === referenceId.length - 1) return null;
  return { moduleId: referenceId.slice(0, hash), exportName: referenceId.slice(hash + 1) };
}

/**
 * @param environment The RSC dev environment.
 * @param entryModuleId How that environment imports
 *   `shims/internal/use-cache-probe-entry`.
 */
export function createDevUseCacheProbe(
  environment: DevEnvironment,
  entryModuleId: string,
): UseCacheProbe {
  return async (request) => {
    const reference = splitReferenceId(request.referenceId);
    if (!reference || request.timeoutMs <= 0) return false;

    const runner = createDirectRunner(environment);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), request.timeoutMs);
      });
      const run = (async () => {
        // Import the entry first: it loads the cache runtime the function's
        // module then registers its fresh copy with.
        const entry = (await runner.import(entryModuleId)) as ProbeEntryModule;
        const module = (await runner.import(reference.moduleId)) as Record<string, unknown>;
        return entry.runUseCacheProbe(module[reference.exportName], request);
      })();
      return await Promise.race([run.catch(() => false), timedOut]);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      // A call still pending in the fresh scope is abandoned with it.
      void runner.close().catch(() => {});
    }
  };
}
