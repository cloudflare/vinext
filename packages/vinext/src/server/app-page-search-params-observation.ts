import {
  markDynamicUsage,
  markRenderRequestApiUsage,
  throwIfInsideCacheScope,
  throwIfStaticGenerationAccessError,
} from "vinext/shims/internal/headers-state";
import {
  makeThenableParams,
  type ThenableParams,
  type ThenableParamsObserver,
} from "vinext/shims/thenable-params";
import {
  isInPrerenderStaticShellRender,
  isInPrerenderStaticShellSsr,
  suspendForPrerenderStaticShell,
  suspendForPrerenderStaticShellSsr,
} from "vinext/shims/prerender-static-shell";
import type { AppPageSearchParams } from "./app-page-head.js";
import { searchParamsToRecord } from "../utils/query.js";

type ClientPageSsrSearchParamsOptions = {
  isForceStatic?: boolean;
  isPprFallbackShell?: boolean;
};

function markAppPageSearchParamsAccess(): void {
  throwIfStaticGenerationAccessError();
  throwIfInsideCacheScope("searchParams");
  markDynamicUsage();
  markRenderRequestApiUsage("searchParams");
}

function createAppPageSearchParamsObserver(): ThenableParamsObserver {
  return {
    observeParamAccess() {
      markAppPageSearchParamsAccess();
    },
    // Like Next.js, dynamic = "error" fails a read of `searchParams.then`, so
    // passing searchParams to a client component fails the render.
    observeThenRead: throwIfStaticGenerationAccessError,
  };
}

/**
 * The observer a route's head hands generateMetadata() and generateViewport()
 * for `searchParams`, or none when a read doesn't count (`force-static`).
 */
export function createAppPageMetadataSearchParamsObserver(
  observe: boolean,
): ThenableParamsObserver | undefined {
  return observe ? createAppPageSearchParamsObserver() : undefined;
}

export function makeObservedAppPageSearchParamsThenable(
  pageSearchParams: AppPageSearchParams,
): ThenableParams<AppPageSearchParams> {
  const observed = makeThenableParams(pageSearchParams, createAppPageSearchParamsObserver());
  return isInPrerenderStaticShellRender()
    ? makeStaticShellSearchParams(observed, () =>
        suspendForPrerenderStaticShell<AppPageSearchParams>("`searchParams`"),
      )
    : observed;
}

/**
 * A page's `searchParams` in a build prerender that validates its static
 * shell. Like Next.js's `makeHangingSearchParams` for a server page and
 * `createPrerenderSearchParamsForClientPage` for a client page
 * (server/request/search-params.ts), awaiting it (`then`, `catch` or
 * `finally`, which `await` and `use()` reach) suspends the page at a hole, so
 * reading the query outside `<Suspense>` leaves the route without a static
 * shell. A page that never awaits it keeps its shell. Once the render stops
 * validating, the query reads as before.
 */
function makeStaticShellSearchParams(
  observed: ThenableParams<AppPageSearchParams>,
  suspend: () => Promise<AppPageSearchParams> | null,
): ThenableParams<AppPageSearchParams> {
  return new Proxy(observed, {
    get(target, prop, receiver) {
      if (prop !== "then" && prop !== "catch" && prop !== "finally") {
        return Reflect.get(target, prop, receiver);
      }
      return (...args: unknown[]) => {
        markAppPageSearchParamsAccess();
        const hole = suspend();
        const source: Promise<AppPageSearchParams> = hole ?? target;
        const method: unknown = Reflect.get(source, prop, source);
        if (typeof method !== "function") return method;
        return Reflect.apply(method, source, args);
      };
    },
  });
}

/**
 * The `searchParams` a client page receives during SSR (see
 * `shims/client-page-root.tsx`). Its RSC payload carries no query, so this is
 * the only place a client page can read it on the server, and a read counts
 * like a server page's: the render is dynamic and won't be stored.
 *
 * `force-static` renders read an empty query, which isn't a read, and PPR
 * fallback shells keep their untracked query, so neither is observed.
 */
export function makeClientPageSsrSearchParamsThenable(
  searchParams: URLSearchParams,
  options: ClientPageSsrSearchParamsOptions,
): ThenableParams<AppPageSearchParams> {
  return makeClientPageSsrSearchParamsThenableFromRecord(
    searchParamsToRecord(searchParams),
    options,
  );
}

/**
 * The client page `searchParams` of one SSR render, one promise per page,
 * keyed by the page's props object as the browser keys its own. React writes
 * `status` and `value` onto a promise it tracks, so a promise shared across
 * pages would show one page's `use()` to a sibling in SSR only.
 *
 * The cache lives in this render's navigation context and is dropped with it.
 */
export function createClientPageSsrSearchParamsSource(
  searchParams: URLSearchParams,
  options: ClientPageSsrSearchParamsOptions,
): (pageProps: object) => ThenableParams<AppPageSearchParams> {
  const pageSearchParams = searchParamsToRecord(searchParams);
  const byPage = new WeakMap<object, ThenableParams<AppPageSearchParams>>();
  return (pageProps) => {
    let thenable = byPage.get(pageProps);
    if (!thenable) {
      thenable = makeClientPageSsrSearchParamsThenableFromRecord(pageSearchParams, options);
      byPage.set(pageProps, thenable);
    }
    return thenable;
  };
}

function makeClientPageSsrSearchParamsThenableFromRecord(
  pageSearchParams: AppPageSearchParams,
  options: ClientPageSsrSearchParamsOptions,
): ThenableParams<AppPageSearchParams> {
  if (options.isForceStatic === true || options.isPprFallbackShell === true) {
    return makeThenableParams(pageSearchParams);
  }
  const observed = makeObservedAppPageSearchParamsThenable(pageSearchParams);
  // A client page reads its query in the SSR render, outside the Flight
  // render that suspends a server page's.
  return isInPrerenderStaticShellSsr()
    ? makeStaticShellSearchParams(observed, () =>
        suspendForPrerenderStaticShellSsr<AppPageSearchParams>(),
      )
    : observed;
}
