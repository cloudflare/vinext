import {
  isPprFallbackShellAbortError,
  type PprFallbackShellState,
} from "vinext/shims/ppr-fallback-shell";
import { discardAppPageRenderState } from "./app-page-render-observation.js";
import type { WarmPprFallbackShellCachesOptions } from "./app-ppr-fallback-shell-render.js";
import {
  printDebugThrownValueForProspectiveRender,
  shouldPrintProspectiveRenderErrors,
} from "./prospective-render-errors.js";

type ProspectiveRenderRuntime = {
  getState(): PprFallbackShellState | null;
  run<T>(shell: { fallbackParamNames: readonly string[]; routePattern: string }, fn: () => T): T;
  warm(options: WarmPprFallbackShellCachesOptions): Promise<void>;
};

/**
 * The prospective render of a Cache Components page's build prerender, which
 * Next.js runs before every prerender's final render
 * (server/app-render/app-render.tsx, prerenderToStream in 16.4.6). It fills
 * the caches and initializes the modules the page loads, so the final render
 * reads them settled, and what it throws is ignored: the final render runs
 * the page again and reports its own errors. Build debugging prints them
 * (app-render.tsx:9395-9408).
 *
 * It is the warm-up a fallback shell already runs, under a shell with no
 * fallback params, so request data leaves holes and the pass ends once its
 * caches settle instead of waiting on them.
 *
 * `buildElement` builds the page's element, or returns null when it failed to
 * build, which leaves nothing to render.
 */
export async function runAppPageProspectiveRender(options: {
  buildElement: () => Promise<WarmPprFallbackShellCachesOptions["element"] | null>;
  renderToReadableStream: WarmPprFallbackShellCachesOptions["renderToReadableStream"];
  routePattern: string;
  runtime: ProspectiveRenderRuntime;
}): Promise<void> {
  const printErrors = shouldPrintProspectiveRenderErrors();
  await options.runtime.run(
    { fallbackParamNames: [], routePattern: options.routePattern },
    async () => {
      const state = options.runtime.getState();
      if (state === null) return;
      const reportError = (error: unknown): void => {
        if (!printErrors || state.abortController.signal.aborted) return;
        if (isPprFallbackShellAbortError(error)) return;
        printDebugThrownValueForProspectiveRender(error, options.routePattern);
      };
      try {
        const element = await options.buildElement();
        if (element === null) return;
        await options.runtime.warm({
          element,
          onError(error) {
            reportError(error);
            return undefined;
          },
          renderToReadableStream: options.renderToReadableStream,
          state,
        });
      } catch (error) {
        reportError(error);
      }
    },
  );
  // Nothing the prospective render observed belongs to the final render.
  discardAppPageRenderState();
}
