/**
 * App Router loader for `<Script strategy="beforeInteractive">` records.
 *
 * vinext hoists the beforeInteractive scripts of the initial shell into
 * `<head>` (server/before-interactive-head.ts). A Script that first renders
 * after that snapshot (inside a Suspense boundary that resolves later) can no
 * longer reach the head, so it renders Next.js's queue record in place instead:
 *
 *   <script>(self.__next_s=self.__next_s||[]).push([src | 0, props])</script>
 *
 * Next.js's App Router bootstrap loads those records in order, each one waiting
 * for the previous, before it hydrates
 * (packages/next/src/client/app-bootstrap.ts, `loadScriptsInSequence`). This
 * module does the same, and goes on loading the records a streamed boundary
 * pushes after the bootstrap started, which Next.js's one-off pass over the
 * array would leave unrun.
 */
import { loadedScripts, scriptCache, setScriptAttributes } from "vinext/shims/script-loader";

type BeforeInteractiveRuntimeRecord = [src: string | 0, props: Record<string, unknown>];

/**
 * What the Script shim asks of the runtime: whether a record for `scriptKey`
 * was server-rendered in place (so hydration renders the same record element),
 * and, with a subscription, to hear when that record's `src` loads or fails.
 */
export type AppBeforeInteractiveScriptRuntime = (
  scriptKey: string,
  subscription?: {
    src: string;
    onReady?: () => void;
    onError?: (error: unknown) => void;
  },
) => boolean;

type BeforeInteractiveRuntimeScope = {
  __next_s?: BeforeInteractiveRuntimeRecord[];
  __VINEXT_APP_SCRIPT__?: AppBeforeInteractiveScriptRuntime;
  __VINEXT_REPORTED_APP_SCRIPT_ERRORS__?: Set<string>;
};

type RuntimeScript = Pick<
  HTMLScriptElement,
  | "setAttribute"
  | "removeAttribute"
  | "src"
  | "text"
  | "onload"
  | "onerror"
  | "async"
  | "defer"
  | "noModule"
>;

type RuntimeElement = {
  id: string;
  getAttribute(name: string): string | null;
};

type RuntimeDocument = {
  createElement(tagName: "script"): RuntimeScript;
  head: { appendChild(script: RuntimeScript): unknown };
  querySelectorAll?(selector: string): Iterable<RuntimeElement>;
};

/** Marks the in-place record element the Script shim renders. */
export const BEFORE_INTERACTIVE_RUNTIME_ATTR = "data-vinext-before-interactive-runtime";

type DeferredLoad = {
  promise: Promise<Event>;
  resolve(event: Event): void;
  reject(error: unknown): void;
};

function createDeferredLoad(): DeferredLoad {
  let resolve!: (event: Event) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<Event>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  // Subscribers attach their own handlers; this only keeps a failed load
  // from surfacing as an unhandled rejection.
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

function getRecordKey([src, props]: BeforeInteractiveRuntimeRecord): string {
  if (typeof props.id === "string" && props.id) return props.id;
  return typeof src === "string" ? src : "";
}

/**
 * Load the queued records in order and resolve once the queue is drained,
 * including records pushed while an earlier one was loading. Called by the App
 * Router bootstrap before it hydrates.
 */
export async function loadBeforeInteractiveRuntimeRecords(
  scope: BeforeInteractiveRuntimeScope = self as BeforeInteractiveRuntimeScope,
  runtimeDocument: RuntimeDocument = document as unknown as RuntimeDocument,
): Promise<void> {
  // The shell's hoisted scripts ran before this module did, so a `<Script>`
  // (or afterInteractive copy) with the same id or src must not insert them
  // again; the Pages bootstrap does the same through `initScriptLoader`
  // (Next.js's `addBeforeInteractiveToCache` in client/script.tsx).
  if (typeof runtimeDocument.querySelectorAll === "function") {
    for (const script of runtimeDocument.querySelectorAll('[data-nscript="beforeInteractive"]')) {
      const key = script.id || script.getAttribute("src");
      if (key) loadedScripts.add(key);
    }
  }

  scope.__VINEXT_APP_SCRIPT__ = (scriptKey, subscription) => {
    if (subscription) {
      void scriptCache.get(subscription.src)?.then(subscription.onReady, (error: unknown) => {
        // A failed record reports once, not again on each remount.
        const reportedErrors = (scope.__VINEXT_REPORTED_APP_SCRIPT_ERRORS__ ??= new Set());
        if (reportedErrors.has(scriptKey)) return;
        reportedErrors.add(scriptKey);
        subscription.onError?.(error);
      });
      return true;
    }
    if (typeof runtimeDocument.querySelectorAll !== "function") return false;
    const recordScripts = runtimeDocument.querySelectorAll(
      `script[${BEFORE_INTERACTIVE_RUNTIME_ATTR}]`,
    );
    for (const script of recordScripts) {
      if (script.getAttribute(BEFORE_INTERACTIVE_RUNTIME_ATTR) === scriptKey) return true;
    }
    return false;
  };

  const loadRecord = (
    record: BeforeInteractiveRuntimeRecord,
    deferredLoad: DeferredLoad | undefined,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const [src, props] = record;
      const key = getRecordKey(record);
      const script = runtimeDocument.createElement("script");
      setScriptAttributes(script as HTMLScriptElement, props);
      if (src) {
        script.src = src;
        script.setAttribute("data-vinext-script-status", "pending");
        script.onload = (event) => {
          script.setAttribute("data-vinext-script-status", "loaded");
          if (key) loadedScripts.add(key);
          deferredLoad?.resolve(event);
          resolve();
        };
        script.onerror = (error) => {
          script.setAttribute("data-vinext-script-status", "error");
          deferredLoad?.reject(error);
          reject(error);
        };
      } else {
        script.text = typeof props.children === "string" ? props.children : "";
      }
      runtimeDocument.head.appendChild(script);
      if (!src) {
        if (key) loadedScripts.add(key);
        // Next.js resolves an inline record on the next task (`setTimeout`);
        // a microtask keeps the order without yielding to the event loop.
        queueMicrotask(resolve);
      }
    });

  let pending = Promise.resolve();
  // Next.js's `loadScriptsInSequence` (client/app-bootstrap.ts) chains the
  // document's records with `reduce`: a record that fails rejects the chain,
  // so no later one is inserted, and only hydration still runs after it logs
  // the error. Next.js loads no record a streamed boundary pushes later; vinext
  // loads those as they arrive, each failure reported on its own, as no
  // sequence of Next.js's covers them.
  // https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/client/app-bootstrap.ts
  let failure: { error: unknown } | null = null;
  const enqueueRecord = (record: BeforeInteractiveRuntimeRecord, inSequence: boolean): void => {
    const [src] = record;
    const deferredLoad = src ? createDeferredLoad() : undefined;
    // Published at once, so a Script hydrating before the load settles (or an
    // afterInteractive copy of the same src) subscribes to this load.
    if (src && deferredLoad) scriptCache.set(src, deferredLoad.promise);
    pending = pending.then(async () => {
      if (inSequence && failure) {
        // Never inserted; a Script waiting on it hears why, rather than
        // waiting forever.
        deferredLoad?.reject(failure.error);
        return;
      }
      try {
        await loadRecord(record, deferredLoad);
      } catch (error: unknown) {
        if (inSequence) failure = { error };
        console.error(error);
      }
    });
  };

  const records = Array.isArray(scope.__next_s) ? scope.__next_s : [];
  const initialRecords = records.splice(0, records.length);
  // Records a streamed boundary pushes from now on load as they arrive.
  const push = records.push.bind(records);
  records.push = (...newRecords: BeforeInteractiveRuntimeRecord[]) => {
    const length = push(...newRecords);
    for (const record of newRecords) enqueueRecord(record, false);
    return length;
  };
  scope.__next_s = records;

  for (const record of initialRecords) enqueueRecord(record, true);
  let observedPending = pending;
  while (true) {
    await observedPending;
    if (observedPending === pending) break;
    observedPending = pending;
  }
}
