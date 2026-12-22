/**
 * The phase request APIs run in, for work a page render schedules with
 * `after()`.
 *
 * Next.js renders a page with a request store in the `render` phase. Once the
 * response closes, it switches every store that `after()` was called in to
 * the `after` phase, and does the same when an `after()` callback starts.
 * There, `headers()`, `cookies()`, `connection()` and `io()` throw: the page
 * would miss them while prerendering and wouldn't know it is dynamic. A Route
 * Handler, a Server Action's body and middleware run in a store of their own,
 * so the request APIs stay allowed in the `after()` work they schedule. A
 * cache scope runs in a `render` phase store of its own, and keeps its own
 * errors.
 *
 * vinext runs each page render in a scope that `after()` work inherits: a
 * callback registered in it runs in it, and so do the continuations of a
 * promise it passes. The scope records whether `after()` was called in it, and
 * the request's response-closed flag ends its `render` phase.
 *
 * Ported from Next.js: packages/next/src/server/request/utils.ts
 * (isRequestApiAllowedInCurrentPhase) and packages/next/src/server/after/after-context.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/request/utils.ts
 */
import { getOrCreateAls } from "./als-registry.js";
import { getRequestContext, isInsideUnifiedScope } from "../unified-request-context.js";

export type PageRenderScope = {
  /** The page's route, as Next.js names it in errors (`/blog/[slug]`). */
  readonly route: string;
  /** Whether `after()` was called in this render: only then does its phase change. */
  afterCalled: boolean;
};

/** The route Next.js renders an unmatched URL's not-found page as. */
export const NOT_FOUND_PAGE_ROUTE = "/_not-found";

const _pageRenderAls = getOrCreateAls<PageRenderScope>("vinext.pageRenderScope.als");

/** A page render's scope, for a render that runs in more than one call. */
export function createPageRenderScope(route: string): PageRenderScope {
  return { route, afterCalled: false };
}

/** Run a page render, whose `after()` work can't call request APIs. */
export function runInPageRenderScope<T>(scope: PageRenderScope | string, fn: () => T): T {
  return _pageRenderAls.run(typeof scope === "string" ? createPageRenderScope(scope) : scope, fn);
}

/** Record an `after()` call in the page render it was called in, if any. */
export function markAfterCalledInPageRender(): void {
  const scope = _pageRenderAls.getStore();
  if (scope) scope.afterCalled = true;
}

/**
 * Record an `after()` callback's registration, and bind the callback to the
 * page render it was registered in, if any. Binding it explicitly keeps it in
 * the render's scope on runtimes whose AsyncLocalStorage has no snapshot.
 */
export function bindAfterCallbackToPageRender<T>(callback: () => T): () => T {
  const scope = _pageRenderAls.getStore();
  if (!scope) return callback;
  scope.afterCalled = true;
  return () => _pageRenderAls.run(scope, callback);
}

/**
 * Whether this work runs in a page render's `render` phase: inside a page
 * render, outside the `after` phase of its `after()` work. Next.js rejects
 * revalidateTag()/revalidatePath() there. A Route Handler, a Server Action's
 * body and middleware run in no page render, so they may revalidate.
 * Ported from Next.js: revalidate() in
 * packages/next/src/server/web/spec-extension/revalidate.ts
 */
export function isInPageRenderPhase(): boolean {
  return _pageRenderAls.getStore() !== undefined && getAfterPhaseRoute() === null;
}

/**
 * The route of the page render whose `after` phase this work runs in, or null
 * when it runs in no page render's `after` phase. Callers still let a cache
 * scope's own errors win, as its store's phase is `render`.
 */
export function getAfterPhaseRoute(): string | null {
  const scope = _pageRenderAls.getStore();
  if (!scope?.afterCalled || !isInsideUnifiedScope()) return null;
  return getRequestContext().afterContext.responseClosed ? scope.route : null;
}
