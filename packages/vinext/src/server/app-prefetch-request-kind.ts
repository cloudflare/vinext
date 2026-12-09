/**
 * The prefetch kinds of Next.js's request protocol, read from
 * `Next-Router-Prefetch` the way Next.js's server reads them.
 *
 * Ported from Next.js 16.4.6:
 * - packages/next/src/server/route-modules/app-page/parse-request-headers.ts
 *   (53-63): `1` is a prefetch, `3` an App Shell prefetch, and `2` or `3` a
 *   runtime prefetch, which Next.js doesn't treat as a prefetch.
 * - packages/next/src/server/base-server.ts (2491-2497): any value other than
 *   `1`, `2` or `3` is dropped.
 * - packages/next/src/client/components/segment-cache/cache.ts (2580-2595):
 *   the client sends `2` for `FetchStrategy.PPRRuntime`, `3` for
 *   `FetchStrategy.RuntimeShell` and `1` for `FetchStrategy.LoadingBoundary`,
 *   none of them with `Next-Router-Segment-Prefetch`.
 */
import { NEXT_ROUTER_PREFETCH_HEADER, NEXT_ROUTER_SEGMENT_PREFETCH_HEADER } from "./headers.js";
import {
  APP_RSC_RENDER_MODE_PREFETCH_APP_SHELL,
  APP_RSC_RENDER_MODE_PREFETCH_PARTIAL,
  type AppRscRenderMode,
} from "./app-rsc-render-mode.js";

/**
 * - `prefetch`: `1`, a static or loading-boundary prefetch.
 * - `runtime`: `2`, a runtime prefetch prerendered for the request up to
 *   Next.js's `PrefetchRuntime` stage (app-render.tsx:2045-2056,
 *   `rewindable-session-shell`).
 * - `runtime-shell`: `3`, the route's App Shell prerendered for the request up
 *   to `ShellRuntime` (`session-shell-only`), with every param but its root
 *   params left out.
 */
export type NextRouterPrefetchKind = "prefetch" | "runtime" | "runtime-shell";

/** The request's prefetch kind, null for a navigation or an unknown value. */
export function readNextRouterPrefetchKind(headers: Headers): NextRouterPrefetchKind | null {
  switch (headers.get(NEXT_ROUTER_PREFETCH_HEADER)) {
    case "1":
      return "prefetch";
    case "2":
      return "runtime";
    case "3":
      return "runtime-shell";
    case null:
    default:
      return null;
  }
}

/**
 * The render mode of an RSC request that names a runtime prefetch kind with
 * Next.js's headers only, as a Next.js client or a CDN replaying one sends it.
 * vinext's own client names the mode in its render-mode header, which wins.
 * Null when the request isn't one: a static prefetch (`1`) is read elsewhere,
 * and a request asking for one segment is a static one, whatever its value.
 *
 * `2` renders through the prefetch stage, as vinext's Partial Prefetching
 * prefetch does; `3` is the App Shell, which the page dispatch renders for the
 * request because the header says so.
 */
export function inferRuntimePrefetchRenderMode(headers: Headers): AppRscRenderMode | null {
  if (headers.has(NEXT_ROUTER_SEGMENT_PREFETCH_HEADER)) return null;
  switch (readNextRouterPrefetchKind(headers)) {
    case "runtime":
      return APP_RSC_RENDER_MODE_PREFETCH_PARTIAL;
    case "runtime-shell":
      return APP_RSC_RENDER_MODE_PREFETCH_APP_SHELL;
    case "prefetch":
    case null:
      return null;
  }
}
