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
  | "console";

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
  /**
   * The React environment a replayed server log came from (" Server ",
   * " Prerender ", trimmed), shown as a label beside the error type, as
   * Next.js's EnvironmentNameLabel does.
   */
  environmentName?: string;
  /**
   * The error's message and its stack as reported, before source mapping
   * rewrites `stack`: a console report with the same key as an error already
   * listed is the same error, as Next.js's mergeErrorEvent tells them apart.
   */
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
): number {
  // A new error pops the dialog open, whatever the current state. The
  // developer can minimize once they've taken stock; subsequent failures will
  // re-expand. A console error is the exception (`expand: false`): like
  // Next.js's collapsed "Console Error" issue, it only joins the list behind
  // the indicator, and leaves an open dialog on the error it shows.
  const expand = options.expand !== false;
  // Like Next.js's mergeErrorEvent, the same error reported twice is listed
  // once: a server error React replays to console.error beside the one its
  // payload throws, or a logged error that is then thrown. A console report
  // of a listed error adds nothing; a thrown one takes the place of its
  // console report, keeping its id.
  const duplicateIndex =
    error.dedupeKey === undefined
      ? -1
      : snapshot.errors.findIndex((listed) => listed.dedupeKey === error.dedupeKey);
  if (duplicateIndex !== -1) {
    const duplicate = snapshot.errors[duplicateIndex]!;
    if (!expand) return duplicate.id;
    if (duplicate.source === "console") {
      snapshot = {
        errors: snapshot.errors.map((listed, index) =>
          index === duplicateIndex ? { ...error, id: duplicate.id } : listed,
        ),
        index: duplicateIndex,
        minimized: false,
      };
      emit();
      return duplicate.id;
    }
  }
  const id = nextErrorId++;
  const next = [...snapshot.errors, { ...error, id }];
  const dropped = next.length > MAX_DEV_OVERLAY_ERRORS ? next.length - MAX_DEV_OVERLAY_ERRORS : 0;
  const errors = dropped > 0 ? next.slice(dropped) : next;
  const isFirst = snapshot.errors.length === 0;
  snapshot = expand
    ? { errors, index: errors.length - 1, minimized: false }
    : {
        errors,
        index: isFirst ? 0 : Math.max(0, Math.min(snapshot.index - dropped, errors.length - 1)),
        minimized: isFirst ? true : snapshot.minimized,
      };
  emit();
  return id;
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
