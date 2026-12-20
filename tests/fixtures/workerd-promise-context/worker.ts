/**
 * Worker for tests/workerd-promise-context.test.ts.
 *
 * Each scenario memoizes a load for the isolate through vinext's own code, the
 * way a production build does, with the function that creates the shared
 * promise compiled by TurboFan first. One request starts the load and settles
 * it; two others await it and then make a subrequest of their own.
 *
 * `./v8-natives.js` is passed to workerd unbundled by the test, since only V8
 * with --allow-natives-syntax can parse it.
 */
// Installs the fetch that vinext's patched fetch() calls, so it goes first.
import { GATED_ORIGIN_URL, origin } from "./origin-fetch";
import { ensureAppRouteModulesLoaded } from "vinext/internal/server/app-route-module-loader";
import { wrapClientReferenceRequire } from "vinext/internal/server/app-streamed-client-references";
import { isolateServerReferenceLoads } from "vinext/internal/server/server-reference-loader";
import { setDataCacheHandler } from "vinext/shims/cache-handler";
import { ensureFetchPatch, refreshStaleFetchInForeground } from "vinext/shims/fetch-cache";
import { runWithExecutionContext } from "vinext/shims/request-context";
// @ts-expect-error -- the test supplies this module
import { isTurbofanned, optimize, optimizeOnNextCallAfter } from "./v8-natives.js";

type Scenario = {
  /**
   * Compile the function that creates the shared promise; whether TurboFan
   * did. A scenario whose creator runs after an await primes asynchronously
   * and leaves the compile to the creator's next call.
   */
  prime(ctx: ExecutionContext): boolean | Promise<boolean>;
  /** Start the shared load of the "gated" source; whether the creator still runs TurboFan code. */
  start(ctx: ExecutionContext): boolean | Promise<boolean>;
  /** The shared load, as a later request gets it, for the request to await. */
  join(ctx: ExecutionContext): unknown;
  /** Whether both joiners await the shared load, when `joined` doesn't say. */
  ready?(): boolean;
  /** More of the run's outcome, for the test. */
  report?(): Record<string, unknown>;
};

// Every load in a scenario runs the same code, primed or gated, so the compiled
// code that creates the gated load is the code the priming calls compiled.
let primeCount = 0;
const sources = new Map<string, Promise<unknown>>();
function primeId(): string {
  const id = `prime-${primeCount++}`;
  sources.set(id, Promise.resolve());
  return id;
}
const loadSource = (id: string) => sources.get(id)!.then(() => ({ id }));

// --- Route modules (app-route-module-loader.ts) -----------------------------

function createRoute(id: string) {
  return {
    page: null as unknown,
    layouts: [null] as unknown[],
    __loadPage: () => loadSource(id),
    __loadLayouts: [() => Promise.resolve({ default: "layout" })],
    __loaded: false,
    __loading: null as Promise<unknown> | null,
  };
}

let gatedRoute: ReturnType<typeof createRoute> | undefined;
const routeModules: Scenario = {
  prime: () => optimize(ensureAppRouteModulesLoaded, () => [createRoute(primeId())]),
  start() {
    gatedRoute = createRoute("gated");
    void ensureAppRouteModulesLoaded(gatedRoute);
    return isTurbofanned(ensureAppRouteModulesLoaded);
  },
  join: () => ensureAppRouteModulesLoaded(gatedRoute),
};

// --- Server references (server-reference-loader.ts) -------------------------

// plugin-rsc's `memoize`, around an async loader like the one it installs.
function memoize<T>(fn: (id: string) => T): (id: string) => T {
  const cache = new Map<string, T>();
  return (id) => {
    if (cache.has(id)) return cache.get(id)!;
    const value = fn(id);
    cache.set(id, value);
    return value;
  };
}

const loadServerModule = async (id: string) => await loadSource(id);
globalThis.__vite_rsc_server_require__ = memoize(loadServerModule);
isolateServerReferenceLoads();
const serverRequire = globalThis.__vite_rsc_server_require__!;

const serverReferences: Scenario = {
  prime: () => optimize(loadServerModule, () => [primeId()]),
  start() {
    void serverRequire("gated");
    return isTurbofanned(loadServerModule);
  },
  join: () => serverRequire("gated"),
};

// --- Client references (app-streamed-client-references.ts) ------------------

globalThis.__vite_rsc_client_require__ = loadSource;
wrapClientReferenceRequire(new Set(), () => undefined);
const clientRequire = globalThis.__vite_rsc_client_require__!;

const clientReferences: Scenario = {
  prime: () => optimize(clientRequire, () => [primeId()]),
  start() {
    void clientRequire("gated");
    return isTurbofanned(clientRequire);
  },
  join: () => clientRequire("gated"),
};

// --- Fetch cache foreground refreshes (fetch-cache.ts) ----------------------

// Every read finds a stale entry, so each fetch() refreshes it first. These
// fetches have no request scope (as in a Pages API route), so concurrent
// refreshes of a key share the isolate's map of them.
let gatedReads = 0;
setDataCacheHandler({
  async get(_key, ctx) {
    if ((ctx?.tags as string[] | undefined)?.includes("gated")) gatedReads++;
    return {
      lastModified: 0,
      cacheState: "stale",
      value: {
        kind: "FETCH",
        data: { headers: {}, body: btoa("stale"), url: "" },
        revalidate: 60,
        tags: [],
      },
    };
  },
  async set() {},
  async revalidateTag() {},
});
ensureFetchPatch();

const gatedInit = { next: { revalidate: 60, tags: ["gated"] } } as RequestInit;
let primeFetchCount = 0;
const fetchCacheRefresh: Scenario = {
  // The refresh starts after the fetch's cache read, so priming fetches run to
  // completion first, and the gated fetch's refresh compiles the creator. Each
  // priming round has a second fetch of the URL join the first one's refresh,
  // so the compiled code also covers joining, which the joiners then run.
  prime: (ctx) =>
    optimizeOnNextCallAfter(refreshStaleFetchInForeground, () =>
      runWithExecutionContext(ctx, async () => {
        const url = `https://origin.test/prime-${primeFetchCount++}`;
        const init = { next: { revalidate: 60 } } as RequestInit;
        await Promise.all([fetch(url, init), fetch(url, init)].map(async (r) => (await r).text()));
      }),
    ),
  // Like a Worker's fetch handler, each request runs in its execution context.
  start(ctx) {
    gatedReads = 0;
    origin.gatedCalls = 0;
    return new Promise<boolean>((resolve) => {
      // The creator calls the origin while it builds the refresh.
      origin.onGatedCall = () => resolve(isTurbofanned(refreshStaleFetchInForeground));
      void runWithExecutionContext(ctx, async () => {
        await (await fetch(GATED_ORIGIN_URL, gatedInit)).text();
      });
    });
  },
  join: (ctx) =>
    runWithExecutionContext(ctx, async () => {
      const body = await (await fetch(GATED_ORIGIN_URL, gatedInit)).text();
      if (body !== "fresh") throw new Error(`the refresh returned ${body}`);
    }),
  // The creator's read and both joiners' reads; each joiner finds the refresh
  // in the same task as its read settles.
  ready: () => gatedReads >= 3,
  report: () => ({
    originFetches: origin.gatedCalls,
    stillTurbofanned: isTurbofanned(refreshStaleFetchInForeground),
  }),
};

// --- Requests ---------------------------------------------------------------

const scenarios: Record<string, Scenario> = {
  routeModules,
  serverReferences,
  clientReferences,
  fetchCacheRefresh,
};
let startedRun: string | null = null;
let joined = 0;

export default {
  async fetch(
    request: Request,
    env: { UPSTREAM: Fetcher },
    ctx: ExecutionContext,
  ): Promise<Response> {
    const url = new URL(request.url);
    const scenario = scenarios[url.searchParams.get("scenario") ?? ""];
    if (!scenario) return new Response("unknown scenario", { status: 400 });

    switch (url.pathname) {
      case "/start": {
        startedRun = null;
        joined = 0;
        let open!: () => void;
        const gate = new Promise<void>((resolve) => {
          open = resolve;
        });
        sources.set("gated", gate);
        origin.gate = gate;
        // Compile the creator and start the load in one task, before the
        // priming loads settle and change what the compiled code assumed.
        let primed = scenario.prime(ctx);
        let created: boolean | Promise<boolean>;
        if (typeof primed === "boolean") {
          created = scenario.start(ctx);
        } else {
          primed = await primed;
          created = scenario.start(ctx);
        }
        created = await created;
        // Joiners wait for this run's id, so none joins before the reset above.
        startedRun = url.searchParams.get("run");
        // Settle the load from this request once both joiners await it.
        const ready = () => joined >= 2 && (scenario.ready?.() ?? true);
        for (let i = 0; !ready() && i < 500; i++) await scheduler.wait(10);
        open();
        return Response.json({ primed, created, joined, ...scenario.report?.() });
      }
      case "/started":
        return new Response(String(startedRun === url.searchParams.get("run")));
      case "/join": {
        joined++;
        // Pending I/O of this request's own, so workerd does not cancel it as
        // hung if its continuation runs in another request.
        void scheduler.wait(10_000);
        await scenario.join(ctx);
        // A subrequest is I/O that this request may only make from its own
        // context.
        const reply = await env.UPSTREAM.fetch("http://upstream/");
        return new Response(await reply.text());
      }
    }
    return new Response("not found", { status: 404 });
  },
};
