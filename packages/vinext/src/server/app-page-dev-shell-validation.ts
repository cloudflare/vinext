/**
 * Next.js dev's static shell validation: after a Cache Components page
 * renders for a request, its shell is prerendered at the `PrefetchRuntime`
 * stage and, when that passes, at the `Static` stage. A shell that comes out
 * empty, with a hole outside every `<Suspense>`, blocks the route, and dev
 * reports it as the build would fail it, naming which kind of data made the
 * hole:
 *
 * - at `PrefetchRuntime`, cookies, headers, params and search params have
 *   resolved, so a hole there waits on uncached data (`fetch`,
 *   `connection()`): Next.js's `DynamicHoleKind.Dynamic`;
 * - at `Static`, they haven't, so a hole only there waits on runtime data:
 *   `DynamicHoleKind.Runtime`.
 *
 * vinext renders each stage's shell as the build renders a path's own shell
 * (server/app-page-dispatch.ts `renderAppPageFallbackShell`): the
 * `PrefetchRuntime` one as a runtime prefetch, on the shared stage controller
 * (shims/internal/staged-rendering.ts, through
 * server/app-runtime-prerender-stages.ts), with the request's cookies,
 * headers and search params; the `Static` one without them. Each reports its
 * prelude, whether a Suspense above the body allowed it to be empty, and the
 * component stack of each hole outside every Suspense
 * (server/app-ssr-entry.ts).
 *
 * Ported from Next.js 16.4.6: packages/next/src/server/app-render/app-render.tsx
 * (`validateStaticShell` :7101-7180, the hole kind of
 * `validateStaticShellAtStage` :7378-7381) and
 * packages/next/src/server/app-render/dynamic-rendering-validation.ts
 * (`trackDynamicHoleInStaticShell` :718-784, `addErrorContext` :790-809,
 * `getStaticShellDisallowedDynamicReasons` :992-1044).
 */
import { InvariantError, RenderStage } from "vinext/shims/internal/staged-rendering";
import { createDynamicBodyError, createRuntimeBodyError } from "./app-blocking-route-errors.js";

/** The stages Next.js validates a shell at, in the order it tries them. */
export type DevShellValidationStage = RenderStage.PrefetchRuntime | RenderStage.Static;

export const DEV_SHELL_VALIDATION_STAGES: readonly DevShellValidationStage[] = [
  RenderStage.PrefetchRuntime,
  RenderStage.Static,
];

/** What a stage's shell render tells the validation. */
export type DevShellValidationRender = {
  /**
   * The render failed or answered a navigation signal. The page's own render
   * reports that, so the shell isn't judged.
   */
  failed: boolean;
  /** The shell's document has a prelude. */
  hasPrelude: boolean;
  /** A hole sat below a Suspense above the body: Next.js's `hasSuspenseAboveBody`. */
  suspenseAboveBody: boolean;
  /** The owner or component stack of each hole outside every Suspense. */
  blockingHoleStacks: readonly string[];
};

/**
 * Like Next.js's `addErrorContext`, the error's stack is its message followed
 * by the stack of the component that left the hole, so the overlay points at
 * the component instead of at vinext.
 */
export function addDevShellErrorContext(error: Error, componentStack: string): Error {
  error.stack = error.name + ": " + error.message + componentStack;
  return error;
}

/**
 * Next.js's `validateStaticShellAtStage` reads a hole at `Static` as runtime
 * data and one at `PrefetchRuntime` as uncached data (app-render.tsx:7378-7381).
 */
export function createDevShellHoleError(stage: DevShellValidationStage, route: string): Error {
  return stage === RenderStage.Static
    ? createRuntimeBodyError(route)
    : createDynamicBodyError(route);
}

/**
 * The errors a stage's shell gives, as Next.js's
 * `getStaticShellDisallowedDynamicReasons`: none when the shell has a prelude
 * or may be empty, else one for each hole outside every Suspense.
 */
export function getDevShellDisallowedReasons(
  route: string,
  stage: DevShellValidationStage,
  render: DevShellValidationRender,
  allowEmptyStaticShell: boolean,
): Error[] {
  if (render.failed || render.hasPrelude) return [];
  if (allowEmptyStaticShell || render.suspenseAboveBody) return [];
  if (render.blockingHoleStacks.length > 0) {
    return render.blockingHoleStacks.map((stack) =>
      addDevShellErrorContext(createDevShellHoleError(stage, route), stack),
    );
  }
  // Next.js's invariant for an empty shell no hole explains
  // (dynamic-rendering-validation.ts:1032-1040).
  return [
    new InvariantError(
      `Route "${route}" did not produce a static shell and Next.js was unable to determine a reason.`,
    ),
  ];
}

/**
 * Validate a page's shell at each stage, stopping at the first that fails, as
 * Next.js's `validateStaticShell` does. A route allowed to block
 * (`instant = false`) passes at every stage, so it renders none.
 */
export async function validateDevStaticShell(options: {
  route: string;
  allowEmptyStaticShell: boolean;
  /**
   * Render the shell of a stage. `withRequestData` tells whether the
   * request's cookies, headers and search params resolve in it, as at
   * `PrefetchRuntime`; the path's params resolve at both stages, as Next.js
   * resolves them at `PrefetchStatic` (app-render.tsx:6493-6533).
   */
  renderShell: (
    withRequestData: boolean,
    stage: DevShellValidationStage,
  ) => Promise<DevShellValidationRender>;
  signal?: AbortSignal;
}): Promise<Error[]> {
  if (options.allowEmptyStaticShell) return [];
  for (const stage of DEV_SHELL_VALIDATION_STAGES) {
    if (options.signal?.aborted) return [];
    const errors = getDevShellDisallowedReasons(
      options.route,
      stage,
      await options.renderShell(stage === RenderStage.PrefetchRuntime, stage),
      false,
    );
    if (errors.length > 0) return errors;
  }
  return [];
}

const pendingValidations = new Map<string, AbortController>();

/**
 * Start a validation of the given page, superseding the one still running for
 * it, as a newer render supersedes Next.js's (app-render.tsx:7036-7040): its
 * errors would describe a page the browser left. The signal aborts when a
 * newer one starts.
 */
export function supersedeDevShellValidation(key: string): {
  signal: AbortSignal;
  done: () => void;
} {
  pendingValidations.get(key)?.abort();
  const controller = new AbortController();
  pendingValidations.set(key, controller);
  return {
    signal: controller.signal,
    done: () => {
      if (pendingValidations.get(key) === controller) pendingValidations.delete(key);
    },
  };
}

type InstantSegmentSlot = {
  configLayouts?: readonly unknown[] | null;
  default?: unknown;
  layout?: unknown;
  layoutIndex?: number;
  page?: unknown;
};

/** A segment module's `instant` export: false, another value, or none. */
function readInstantExport(mod: unknown): "false" | "set" | null {
  if (mod === null || (typeof mod !== "object" && typeof mod !== "function")) return null;
  if (!("instant" in mod)) return null;
  const instant = (mod as { instant?: unknown }).instant;
  if (instant === undefined) return null;
  return instant === false ? "false" : "set";
}

/**
 * Whether a page may render blocking, from its loaded segment modules, as
 * Next.js's `isPageAllowedToBlock` walks the loader tree
 * (server/app-render/instant-validation/instant-config.tsx:80-110): from the
 * root, the first segment with an `instant` export decides, `false` allowing
 * it; a segment without one looks at its children and the parallel slots at
 * its level. The build reads the same from the files
 * (build/app-page-static-eligibility.ts `isAppPageRouteAllowedToBlock`).
 */
export function isAppPageRouteModulesAllowedToBlock(route: {
  layouts: readonly unknown[];
  page?: unknown;
  slots?: Readonly<Record<string, InstantSegmentSlot>> | null;
}): boolean {
  const slotChainAllows = (slot: InstantSegmentSlot): boolean => {
    for (const mod of [...(slot.configLayouts ?? []), slot.layout, slot.page ?? slot.default]) {
      const instant = readInstantExport(mod);
      if (instant !== null) return instant === "false";
    }
    return false;
  };
  const slots = Object.values(route.slots ?? {});
  const innermost = route.layouts.length - 1;
  const fromLayout = (index: number): boolean => {
    if (index > innermost) return readInstantExport(route.page) === "false";
    const instant = readInstantExport(route.layouts[index]);
    if (instant !== null) return instant === "false";
    if (fromLayout(index + 1)) return true;
    return slots.some(
      (slot) =>
        (slot.layoutIndex === undefined || slot.layoutIndex < 0 ? innermost : slot.layoutIndex) ===
          index && slotChainAllows(slot),
    );
  };
  return fromLayout(0);
}
