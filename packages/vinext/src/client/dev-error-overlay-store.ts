// Module-level store for the dev error overlay. Lives in its own file so the
// overlay React component (dev-error-overlay.tsx) can subscribe via
// useSyncExternalStore without circular imports.

export type Source =
  | "server"
  | "vite"
  | "uncaught"
  | "caught"
  | "window-error"
  | "unhandledrejection"
  | "console-error"
  // A Pages Router console.error of an Error, which Next.js shows as a
  // Runtime Error.
  | "pages-console-error";

// Whether a report came from console.error, in either router.
export function isConsoleErrorSource(source: Source): boolean {
  return source === "console-error" || source === "pages-console-error";
}

export type ReportedError = {
  id: number;
  source: Source;
  name: string | undefined;
  message: string;
  stack: string | undefined;
  ignoredStackFrames: boolean[] | undefined;
  projectRoot: string | undefined;
  codeFrame: OverlayCodeFrame | undefined;
  componentStack: string | undefined;
  // The React environment a replayed log came from ("Server", "Prerender").
  environmentName?: string;
  // Reports with the same key are one issue; the later ones are dropped.
  dedupeKey?: string;
};

export type OverlayCodeFrame = {
  file: string;
  line: number;
  column: number;
  methodName?: string;
  lines: OverlayCodeFrameLine[];
};

type OverlayCodeFrameLine = {
  line: number;
  text: string;
  isErrorLine: boolean;
};

export type OverlayState = {
  errors: ReportedError[];
  index: number;
  minimized: boolean;
};

// Cap the buffer so a hot-reloading loop or an effect that throws on every
// render can't grow the array (and its retained stack strings) without
// bound. FIFO eviction keeps the most recent failures.
const MAX_DEV_OVERLAY_ERRORS = 50;

let snapshot: OverlayState = { errors: [], index: 0, minimized: false };
const listeners = new Set<() => void>();
let nextErrorId = 1;

function emit(): void {
  for (const fn of listeners) fn();
}

export function subscribeOverlay(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function getOverlaySnapshot(): OverlayState {
  return snapshot;
}

export function reportToOverlay(
  error: Omit<ReportedError, "id">,
  options: { expand?: boolean } = {},
): { id: number; inserted: boolean } {
  // A new error pops the dialog open, whatever the current state. The
  // developer can minimize once they've taken stock; subsequent failures will
  // re-expand. An error reported with `expand: false` (a console error, which
  // Next.js shows collapsed) leaves a minimized or closed overlay minimized.
  const expand = options.expand ?? true;
  // As in Next.js's mergeErrorEvent, a duplicate leaves the overlay as it is.
  // Returns the entry it matched (inserted: false), else the new entry's id.
  // A key matches when either side came from console.error; runtime reports
  // stay one entry each, as before (selectUnreportedInitialDevServerErrors
  // counts them per React report).
  if (error.dedupeKey !== undefined) {
    const existing = snapshot.errors.find(
      (entry) =>
        entry.dedupeKey === error.dedupeKey &&
        (isConsoleErrorSource(entry.source) || isConsoleErrorSource(error.source)),
    );
    if (existing) return { id: existing.id, inserted: false };
  }
  const id = nextErrorId++;
  const next = [...snapshot.errors, { ...error, id }];
  const dropped = next.length > MAX_DEV_OVERLAY_ERRORS ? next.length - MAX_DEV_OVERLAY_ERRORS : 0;
  const errors = dropped > 0 ? next.slice(dropped) : next;
  snapshot = {
    errors,
    index: errors.length - 1,
    minimized: expand ? false : snapshot.errors.length === 0 || snapshot.minimized,
  };
  emit();
  return { id, inserted: true };
}

export function updateOverlayErrorStack(
  id: number,
  stack: string | undefined,
  ignoredStackFrames?: boolean[],
  codeFrame?: OverlayCodeFrame,
  projectRoot?: string,
): void {
  if (!snapshot.errors.some((error) => error.id === id)) return;
  snapshot = {
    ...snapshot,
    errors: snapshot.errors.map((error) =>
      error.id === id ? { ...error, stack, ignoredStackFrames, codeFrame, projectRoot } : error,
    ),
  };
  emit();
}

export function dismissOverlay(): void {
  if (snapshot.errors.length === 0 && snapshot.index === 0 && !snapshot.minimized) return;
  snapshot = { errors: [], index: 0, minimized: false };
  emit();
}

export function setOverlayIndex(index: number): void {
  if (index < 0 || index >= snapshot.errors.length) return;
  snapshot = { ...snapshot, index };
  emit();
}

export function minimizeOverlay(): void {
  if (snapshot.minimized) return;
  snapshot = { ...snapshot, minimized: true };
  emit();
}

export function expandOverlay(): void {
  if (!snapshot.minimized) return;
  snapshot = { ...snapshot, minimized: false };
  emit();
}
