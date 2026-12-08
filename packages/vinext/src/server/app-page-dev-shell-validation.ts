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
 * A hole in `generateMetadata()` or `generateViewport()` is reported with its
 * own message (shims/framework-boundaries.tsx marks them in the tree). A page
 * with `ensureStatic = "navigation"` must be fully static, so it is held to
 * Next.js's stricter rules for static routes.
 *
 * Like Next.js, the server isn't rendered again: the request's own Flight
 * output, collected by stage (server/app-page-dev-staged-render.ts), is
 * replayed into an HTML prerender that stops at the end of the stage's chunks.
 * The HTML render reports each hole its abort left (server/app-ssr-entry.ts).
 *
 * Ported from Next.js 16.4.6: packages/next/src/server/app-render/app-render.tsx
 * (`validateStaticShell` :7101-7180, `validateStaticShellAtStage` :7360-7580)
 * and packages/next/src/server/app-render/dynamic-rendering-validation.ts
 * (`trackOutletSuspenseAboveBody` :172-183, `trackDynamicAccessInStaticRoute`
 * :185-288, `create*Error*` :540-645, `trackDynamicHoleInStaticShell`
 * :718-784, `addErrorContext` :790-809, `getDisallowedReasonsInStaticRoute`
 * :935-990, `getStaticShellDisallowedDynamicReasons` :992-1044).
 */
import { InvariantError, RenderStage } from "vinext/shims/internal/staged-rendering";
import {
  METADATA_BOUNDARY_NAME,
  OUTLET_BOUNDARY_NAME,
  VIEWPORT_BOUNDARY_NAME,
} from "vinext/shims/internal/framework-boundary-names";
import {
  createDynamicBodyError,
  createDynamicBodyErrorInStaticRoute,
  createDynamicMetadataError,
  createDynamicMetadataErrorInStaticRoute,
  createDynamicOrRuntimeBodyError,
  createDynamicOrRuntimeMetadataError,
  createDynamicOrRuntimeViewportError,
  createDynamicViewportError,
  createDynamicViewportErrorInStaticRoute,
  createNonPrerenderableMetadataErrorInStaticRoute,
  createNonPrerenderableViewportErrorInStaticRoute,
  createRuntimeBodyError,
  createRuntimeBodyErrorInStaticRoute,
  createRuntimeMetadataError,
  createRuntimeMetadataErrorInStaticRoute,
  createRuntimeViewportError,
  createRuntimeViewportErrorInStaticRoute,
} from "./app-blocking-route-errors.js";
import { createNonPrerenderableBodyErrorInStaticRoute } from "./app-ensure-static.js";
import { isSuspenseAboveBodyHole, isSuspenseBoundedHole } from "./app-suspense-above-body.js";

/** The stages Next.js validates a shell at, in the order it tries them. */
export type DevShellValidationStage = RenderStage.PrefetchRuntime | RenderStage.Static;

export const DEV_SHELL_VALIDATION_STAGES: readonly DevShellValidationStage[] = [
  RenderStage.PrefetchRuntime,
  RenderStage.Static,
];

/**
 * What data a hole waits on, as Next.js's `StaticValidationHoleKind`: dev
 * tells runtime data from uncached data by the stage, the build can't.
 */
export type ShellHoleKind = "runtime" | "dynamic" | "runtime-or-dynamic";

/** A hole the abort of a shell's HTML prerender left. */
export type ShellHole = {
  /** React's component stack of the hole. */
  componentStack: string;
  /** React's owner stack of the hole, where the render had one (dev). */
  ownerStack?: string | null;
};

/** Next.js's `PreludeState`. */
export type ShellPreludeState = "full" | "empty" | "errored";

/** What a stage's shell render tells the validation. */
export type DevShellValidationRender = {
  prelude: ShellPreludeState;
  /** Each hole the shell's abort left. */
  holes: readonly ShellHole[];
  /**
   * The error of a Client Component's sync IO that aborted the shell, as
   * Next.js's `clientDynamic.syncDynamicErrorWithStack`.
   */
  syncIOError?: Error | null;
  /**
   * The stage's Flight output is shorter than the whole render's: the server
   * left data for a later stage (Next.js's `stageIsPartial`).
   */
  isServerPartial: boolean;
};

/** Next.js's `DynamicValidationState`. */
export type ShellValidationState = {
  hasSuspenseAboveBody: boolean;
  dynamicMetadata: Error | null;
  hasAllowedDynamic: boolean;
  dynamicErrors: Error[];
};

export function createShellValidationState(): ShellValidationState {
  return {
    hasSuspenseAboveBody: false,
    dynamicMetadata: null,
    hasAllowedDynamic: false,
    dynamicErrors: [],
  };
}

// Next.js's hasMetadataRegex, hasViewportRegex and hasOutletRegex
// (dynamic-rendering-validation.ts:112-118).
const hasMetadataRegex = new RegExp(`\\n\\s+at ${METADATA_BOUNDARY_NAME}[\\n\\s]`);
const hasViewportRegex = new RegExp(`\\n\\s+at ${VIEWPORT_BOUNDARY_NAME}[\\n\\s]`);
const hasOutletRegex = new RegExp(`\\n\\s+at ${OUTLET_BOUNDARY_NAME}[\\n\\s]`);

/**
 * Like Next.js's `addErrorContext`, the error's stack is its message followed
 * by the owner stack of the component that left the hole, else its component
 * stack, so the overlay points at the component instead of at vinext.
 */
export function addDevShellErrorContext(error: Error, hole: ShellHole | string): Error {
  const stack = typeof hole === "string" ? hole : hole.ownerStack || hole.componentStack;
  error.stack = error.name + ": " + error.message + stack;
  return error;
}

/**
 * Next.js's `validateStaticShellAtStage` reads a hole at `Static` as runtime
 * data and one at `PrefetchRuntime` as uncached data (app-render.tsx:7378-7381).
 */
export function getDevShellHoleKind(stage: DevShellValidationStage): ShellHoleKind {
  return stage === RenderStage.Static ? "runtime" : "dynamic";
}

function createBodyError(kind: ShellHoleKind, route: string): Error {
  switch (kind) {
    case "runtime":
      return createRuntimeBodyError(route);
    case "dynamic":
      return createDynamicBodyError(route);
    case "runtime-or-dynamic":
      return createDynamicOrRuntimeBodyError(route);
  }
}

function createMetadataError(kind: ShellHoleKind, route: string): Error {
  switch (kind) {
    case "runtime":
      return createRuntimeMetadataError(route);
    case "dynamic":
      return createDynamicMetadataError(route);
    case "runtime-or-dynamic":
      return createDynamicOrRuntimeMetadataError(route);
  }
}

function createViewportError(kind: ShellHoleKind, route: string): Error {
  switch (kind) {
    case "runtime":
      return createRuntimeViewportError(route);
    case "dynamic":
      return createDynamicViewportError(route);
    case "runtime-or-dynamic":
      return createDynamicOrRuntimeViewportError(route);
  }
}

function createBodyErrorInStaticRoute(kind: ShellHoleKind, route: string): Error {
  switch (kind) {
    case "runtime":
      return createRuntimeBodyErrorInStaticRoute(route);
    case "dynamic":
      return createDynamicBodyErrorInStaticRoute(route);
    case "runtime-or-dynamic":
      return createNonPrerenderableBodyErrorInStaticRoute(route);
  }
}

function createMetadataErrorInStaticRoute(kind: ShellHoleKind, route: string): Error {
  switch (kind) {
    case "runtime":
      return createRuntimeMetadataErrorInStaticRoute(route);
    case "dynamic":
      return createDynamicMetadataErrorInStaticRoute(route);
    case "runtime-or-dynamic":
      return createNonPrerenderableMetadataErrorInStaticRoute(route);
  }
}

function createViewportErrorInStaticRoute(kind: ShellHoleKind, route: string): Error {
  switch (kind) {
    case "runtime":
      return createRuntimeViewportErrorInStaticRoute(route);
    case "dynamic":
      return createDynamicViewportErrorInStaticRoute(route);
    case "runtime-or-dynamic":
      return createNonPrerenderableViewportErrorInStaticRoute(route);
  }
}

/**
 * The outlet only waits for metadata and viewport, whose own boundaries
 * report them. Its stack still crosses the root layout, so it can show a
 * Suspense above the body (Next.js's `trackOutletSuspenseAboveBody`).
 */
function trackOutletSuspenseAboveBody(hole: ShellHole, state: ShellValidationState): void {
  if (isSuspenseAboveBodyHole(hole.componentStack)) state.hasSuspenseAboveBody = true;
}

/** Next.js's `trackDynamicHoleInStaticShell`, for a shell that may stream. */
export function trackDynamicHoleInStaticShell(
  hole: ShellHole,
  state: ShellValidationState,
  route: string,
  kind: ShellHoleKind,
  syncIOError: Error | null,
): void {
  const { componentStack } = hole;
  if (hasOutletRegex.test(componentStack)) {
    trackOutletSuspenseAboveBody(hole, state);
    return;
  }
  if (hasMetadataRegex.test(componentStack)) {
    // Reported only when the rest of the shell is static
    // (getStaticShellDisallowedDynamicReasons).
    state.dynamicMetadata = addDevShellErrorContext(createMetadataError(kind, route), hole);
    return;
  }
  if (hasViewportRegex.test(componentStack)) {
    // Unlike metadata, the viewport can't stream behind a Suspense.
    state.dynamicErrors.push(addDevShellErrorContext(createViewportError(kind, route), hole));
    return;
  }
  if (isSuspenseAboveBodyHole(componentStack)) {
    // A Suspense above the body is the user's opt-in to an empty shell.
    state.hasAllowedDynamic = true;
    state.hasSuspenseAboveBody = true;
    return;
  }
  if (isSuspenseBoundedHole(componentStack)) {
    state.hasAllowedDynamic = true;
    return;
  }
  if (syncIOError) {
    state.dynamicErrors.push(syncIOError);
    return;
  }
  state.dynamicErrors.push(addDevShellErrorContext(createBodyError(kind, route), hole));
}

/**
 * Next.js's `trackDynamicAccessInStaticRoute`, for a route that must be fully
 * static (`ensureStatic = "navigation"`): a hole the server left is an error
 * even inside a Suspense, and metadata and viewport holes are always errors.
 */
export function trackDynamicAccessInStaticRoute(
  hole: ShellHole,
  state: ShellValidationState,
  route: string,
  kind: ShellHoleKind,
  syncIOError: Error | null,
  isServerPartial: boolean,
): void {
  const { componentStack } = hole;
  if (hasOutletRegex.test(componentStack)) {
    trackOutletSuspenseAboveBody(hole, state);
    return;
  }
  if (hasMetadataRegex.test(componentStack)) {
    state.dynamicErrors.push(
      addDevShellErrorContext(createMetadataErrorInStaticRoute(kind, route), hole),
    );
    return;
  }
  if (hasViewportRegex.test(componentStack)) {
    state.dynamicErrors.push(
      addDevShellErrorContext(createViewportErrorInStaticRoute(kind, route), hole),
    );
    return;
  }

  let hasSuspense = false;
  if (isSuspenseAboveBodyHole(componentStack)) {
    state.hasSuspenseAboveBody = true;
    hasSuspense = true;
  } else if (isSuspenseBoundedHole(componentStack)) {
    hasSuspense = true;
  }

  if (hasSuspense) {
    // With the server's data complete, the hole is client-only code, which a
    // Suspense may stream. A sync IO abort is client-only too.
    if (!isServerPartial || syncIOError) {
      state.hasAllowedDynamic = true;
      return;
    }
    // Any other hole may be the server's, which no Suspense allows.
    state.dynamicErrors.push(
      addDevShellErrorContext(createBodyErrorInStaticRoute(kind, route), hole),
    );
    return;
  }

  if (syncIOError) {
    state.dynamicErrors.push(syncIOError);
    return;
  }

  state.dynamicErrors.push(
    addDevShellErrorContext(
      isServerPartial ? createBodyErrorInStaticRoute(kind, route) : createBodyError(kind, route),
      hole,
    ),
  );
}

/** Next.js's `getStaticShellDisallowedDynamicReasons`. */
export function getStaticShellDisallowedDynamicReasons(
  route: string,
  prelude: ShellPreludeState,
  state: ShellValidationState,
  allowEmptyStaticShell: boolean,
): Error[] {
  // A shell that is static but for its metadata: the dynamic data in
  // generateMetadata() was probably a mistake, which no opt-in excuses.
  if (
    prelude === "full" &&
    !state.hasAllowedDynamic &&
    state.dynamicErrors.length === 0 &&
    state.dynamicMetadata
  ) {
    return [state.dynamicMetadata];
  }
  if (allowEmptyStaticShell || state.hasSuspenseAboveBody) return [];
  if (prelude !== "full") {
    if (state.dynamicErrors.length > 0) return state.dynamicErrors;
    if (prelude === "empty") {
      return [
        new InvariantError(
          `Route "${route}" did not produce a static shell and Next.js was unable to determine a reason.`,
        ),
      ];
    }
  }
  return [];
}

/** Next.js's `getDisallowedReasonsInStaticRoute`. */
export function getDisallowedReasonsInStaticRoute(
  route: string,
  prelude: ShellPreludeState,
  state: ShellValidationState,
  allowEmptyStaticShell: boolean,
  isServerPartial: boolean,
): Error[] {
  // An empty shell may be allowed, but data the server couldn't prerender
  // never is on a route that must be static.
  if (!isServerPartial && (allowEmptyStaticShell || state.hasSuspenseAboveBody)) return [];
  if (state.dynamicErrors.length > 0) return state.dynamicErrors;
  // Data passed to a Client Component without `use()` leaves no hole to point
  // at, but the server still left it out.
  if (isServerPartial) {
    return [
      new Error(
        `Route "${route}": Next.js encountered data that is not available during a static prerender, but is unable to provide a location.`,
      ),
    ];
  }
  if (prelude === "empty" || prelude === "errored") {
    return [
      new InvariantError(
        `Route "${route}" did not produce a static shell and Next.js was unable to determine a reason.`,
      ),
    ];
  }
  return [];
}

/** The errors one stage's shell gives, as `validateStaticShellAtStage` reads them. */
export function getDevShellDisallowedReasons(options: {
  route: string;
  stage: DevShellValidationStage;
  render: DevShellValidationRender;
  allowEmptyStaticShell: boolean;
  /** The page exports `ensureStatic = "navigation"`. */
  mustBeStatic: boolean;
}): Error[] {
  const { route, render, allowEmptyStaticShell } = options;
  const kind = getDevShellHoleKind(options.stage);
  const state = createShellValidationState();
  const syncIOError = render.syncIOError ?? null;
  for (const hole of render.holes) {
    if (options.mustBeStatic) {
      trackDynamicAccessInStaticRoute(
        hole,
        state,
        route,
        kind,
        syncIOError,
        render.isServerPartial,
      );
    } else {
      trackDynamicHoleInStaticShell(hole, state, route, kind, syncIOError);
    }
  }
  return options.mustBeStatic
    ? getDisallowedReasonsInStaticRoute(
        route,
        render.prelude,
        state,
        allowEmptyStaticShell,
        render.isServerPartial,
      )
    : getStaticShellDisallowedDynamicReasons(route, render.prelude, state, allowEmptyStaticShell);
}

/**
 * Validate a page's shell at each stage, stopping at the first that fails, as
 * Next.js's `validateStaticShell` does.
 */
export async function validateDevStaticShell(options: {
  route: string;
  allowEmptyStaticShell: boolean;
  mustBeStatic: boolean;
  /** Render the shell of a stage from the request's Flight output. */
  renderShell: (stage: DevShellValidationStage) => Promise<DevShellValidationRender>;
  signal?: AbortSignal;
}): Promise<Error[]> {
  for (const stage of DEV_SHELL_VALIDATION_STAGES) {
    if (options.signal?.aborted) return [];
    const errors = getDevShellDisallowedReasons({
      route: options.route,
      stage,
      render: await options.renderShell(stage),
      allowEmptyStaticShell: options.allowEmptyStaticShell,
      mustBeStatic: options.mustBeStatic,
    });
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
