/**
 * next/client shim
 *
 * `next/client` is the Pages Router's browser bootstrap in Next.js
 * (packages/next/client.js: `module.exports = require('./dist/client/index')`),
 * and its exports are `emitter`, `hydrate`, `initialize`, `router` and
 * `version` (packages/next/src/client/index.tsx).
 *
 * vinext had no shim for it, so `import ... from "next/client"` loaded the
 * real Next.js module. On the server that works, but in the browser its
 * dependency graph reads `process.env.*` at module evaluation
 * (dist/client/react-client-callbacks/on-recoverable-error.js:29 reads
 * `process.env.__NEXT_EXPOSE_TESTING_API`, dist/shared/lib/router/router.js:64
 * reads `process.env.__NEXT_HAS_REWRITES`), which only Next.js's own
 * DefinePlugin replaces. The browser has no `process`, so evaluating the
 * module threw a ReferenceError, the client component that imported it never
 * rendered, and the error boundary replaced the page
 * (test/e2e/app-dir/app-esm-js, "should preserve browser API exports for ESM
 * and CommonJS imports", read `{}`).
 *
 * vinext's generated Pages client entry (entries/pages-client-entry.ts) does
 * what `initialize()` and `hydrate()` do in Next.js, so here they only keep
 * the module's surface: `initialize()` resolves with the page's asset prefix,
 * as Next.js's does, and `hydrate()` resolves once called. `router` is the
 * live binding Next.js's `hydrate()` assigns with the Pages Router instance
 * before the first render (packages/next/src/client/index.tsx:74, :953).
 * vinext's client entries assign it at the same point, in the router shim
 * (shims/router.ts, `pagesClientRouter`); it stays unassigned on the server
 * and in the App Router, as in Next.js.
 */

type EventHandler = (...events: unknown[]) => void;

/** Next.js's `MittEmitter` (packages/next/src/shared/lib/mitt.ts). */
export type MittEmitter = {
  on(type: string, handler: EventHandler): void;
  off(type: string, handler: EventHandler): void;
  emit(type: string, ...events: unknown[]): void;
};

function mitt(): MittEmitter {
  const all: Record<string, EventHandler[]> = Object.create(null);
  return {
    on(type, handler) {
      (all[type] ||= []).push(handler);
    },
    off(type, handler) {
      const handlers = all[type];
      if (handlers) handlers.splice(handlers.indexOf(handler) >>> 0, 1);
    },
    emit(type, ...events) {
      for (const handler of (all[type] || []).slice()) handler(...events);
    },
  };
}

/** packages/next/src/client/index.tsx: `export const version = process.env.__NEXT_VERSION`. */
export const version: string = process.env.__NEXT_VERSION ?? "vinext";

export const emitter: MittEmitter = mitt();

// Re-exported, so the binding stays live; see the module comment.
export { _pagesClientRouter as router } from "./router.js";

export async function initialize(_opts: unknown = {}): Promise<{ assetPrefix: string }> {
  const assetPrefix = typeof window === "undefined" ? "" : window.__NEXT_DATA__?.assetPrefix;
  return { assetPrefix: assetPrefix || "" };
}

export async function hydrate(_opts?: unknown): Promise<void> {}
