import { describe, expect, it } from "vite-plus/test";
import {
  createPprFallbackShellState,
  preparePprFallbackShellFinalRender,
  runWithPprFallbackShellState,
} from "../packages/vinext/src/shims/ppr-fallback-shell.js";
import { makeThenableParams } from "../packages/vinext/src/shims/thenable-params.js";
import { runWithRootParamsScope } from "../packages/vinext/src/shims/root-params.js";
import {
  RenderStage,
  StagedRenderingController,
  SyncIOMode,
} from "../packages/vinext/src/shims/internal/staged-rendering.js";
import { workUnitAsyncStorage } from "../packages/vinext/src/shims/internal/work-unit-async-storage.js";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("makeThenableParams", () => {
  it("is awaitable even when params contain then", async () => {
    // eslint-disable-next-line unicorn/no-thenable
    const params = makeThenableParams({ then: "foo" });
    // If `then` were shadowing Promise.prototype.then, `await` would try to
    // treat the object as a thenable and call `then` with resolve/reject,
    // producing garbage or hanging. This must resolve to the plain object.
    const resolved = await params;
    // eslint-disable-next-line unicorn/no-thenable
    expect(resolved).toEqual({ then: "foo" });
  });

  it("resolves at the staged navigation render's stages when awaited in it, like Next.js", async () => {
    // Next.js: createStagedRenderParamsImpl (params.ts:546-590) and
    // createStagedRenderSearchParams (search-params.ts:324-345). The params
    // are built before the render, so the stage applies where they're awaited.
    const controller = new StagedRenderingController({
      abortSignal: null,
      abandonController: null,
      syncIO: SyncIOMode.AllowedInRuntimeOrDynamic,
      finalStage: null,
    });
    const params = makeThenableParams({ slug: "post" });
    const searchParams = makeThenableParams({ q: "x" }, undefined, { isSearchParams: true });
    const noParams = makeThenableParams({});
    const settled: string[] = [];
    workUnitAsyncStorage.run({ type: "request", stagedRendering: controller }, () => {
      void params.then(() => settled.push("params"));
      void searchParams.then(() => settled.push("searchParams"));
      void noParams.then(() => settled.push("noParams"));
    });

    // Synchronous access isn't staged.
    expect(params.slug).toBe("post");
    await delay(0);
    expect(settled).toEqual(["noParams"]);

    controller.advanceStage(RenderStage.PrefetchStatic);
    await delay(0);
    expect(settled).toEqual(["noParams", "params"]);

    controller.advanceStage(RenderStage.Static);
    await delay(0);
    expect(settled).toEqual(["noParams", "params"]);

    controller.advanceStage(RenderStage.PrefetchRuntime);
    await delay(0);
    expect(settled).toEqual(["noParams", "params", "searchParams"]);

    // Outside a staged render, the same thenable resolves at once.
    await expect(searchParams).resolves.toEqual({ q: "x" });
  });

  it("resolves fallback params after the static stage of a staged navigation, like Next.js", async () => {
    // Next.js: createStagedRenderParamsImpl (params.ts:546-590) chains params
    // holding a fallback route param off `sharedParamsParent`
    // (runtimeUrlData); app-page-runtime.ts:1680-1705 sets them.
    const controller = new StagedRenderingController({
      abortSignal: null,
      abandonController: null,
      syncIO: SyncIOMode.AllowedInRuntimeOrDynamic,
      finalStage: null,
    });
    const fallback = makeThenableParams({ locale: "en", slug: "new-post" });
    const generated = makeThenableParams({ locale: "en" });
    const settled: string[] = [];
    workUnitAsyncStorage.run(
      { type: "request", stagedRendering: controller, stagedFallbackParams: new Set(["slug"]) },
      () => {
        void fallback.then(() => settled.push("fallback"));
        void generated.then(() => settled.push("generated"));
      },
    );

    controller.advanceStage(RenderStage.Static);
    await delay(0);
    expect(settled).toEqual(["generated"]);

    controller.advanceStage(RenderStage.PrefetchRuntime);
    await delay(0);
    expect(settled).toEqual(["generated", "fallback"]);
  });

  it("resolves root-only params in a staged navigation's shell, like Next.js", async () => {
    // Next.js: createStagedRenderParamsImpl (params.ts:567-604) delays static
    // params to the static stage unless every param is a root param.
    const controller = new StagedRenderingController({
      abortSignal: null,
      abandonController: null,
      syncIO: SyncIOMode.AllowedInRuntimeOrDynamic,
      finalStage: null,
    });
    const rootOnly = makeThenableParams({ lang: "en" });
    const mixed = makeThenableParams({ lang: "en", slug: "post" });
    const settled: string[] = [];
    void runWithRootParamsScope({ lang: "en" }, () =>
      workUnitAsyncStorage.run({ type: "request", stagedRendering: controller }, () => {
        void rootOnly.then(() => settled.push("rootOnly"));
        void mixed.then(() => settled.push("mixed"));
      }),
    );

    controller.advanceStage(RenderStage.ShellStatic);
    await delay(0);
    expect(settled).toEqual(["rootOnly"]);

    controller.advanceStage(RenderStage.PrefetchStatic);
    await delay(0);
    expect(settled).toEqual(["rootOnly", "mixed"]);
  });

  it("resolves params at the runtime URL stage of a runtime prerender, like Next.js", async () => {
    // Next.js: createRuntimePrerenderParams (params.ts:410-459) and
    // createRuntimePrerenderSearchParams (search-params.ts:237-274): the
    // session shell before `runtimeUrlData` is the same for every URL; root
    // params and no params resolve at once.
    const controller = new StagedRenderingController({
      abortSignal: null,
      abandonController: null,
      syncIO: SyncIOMode.AllowedInDynamic,
      finalStage: RenderStage.PrefetchRuntime,
    });
    const params = makeThenableParams({ lang: "en", slug: "post" });
    const rootOnly = makeThenableParams({ lang: "en" });
    const searchParams = makeThenableParams({ q: "x" }, undefined, { isSearchParams: true });
    const noParams = makeThenableParams({});
    const settled: string[] = [];
    void runWithRootParamsScope({ lang: "en" }, () =>
      workUnitAsyncStorage.run(
        {
          type: "prerender-runtime",
          renderSignal: new AbortController().signal,
          stagedRendering: controller,
        },
        () => {
          void params.then(() => settled.push("params"));
          void rootOnly.then(() => settled.push("rootOnly"));
          void searchParams.then(() => settled.push("searchParams"));
          void noParams.then(() => settled.push("noParams"));
        },
      ),
    );

    await delay(0);
    expect(settled.sort()).toEqual(["noParams", "rootOnly"]);

    controller.advanceStage(RenderStage.ShellRuntime);
    await delay(0);
    expect(settled.sort()).toEqual(["noParams", "rootOnly"]);

    controller.advanceStage(RenderStage.PrefetchRuntime);
    await delay(0);
    expect(settled.sort()).toEqual(["noParams", "params", "rootOnly", "searchParams"]);
  });

  it("leaves params to a hole in a runtime prerender that ends at the session shell", async () => {
    // Next.js: an App Shell (finalStage ShellRuntime) never reaches
    // `runtimeUrlData`, so params.ts:440-450 returns a hanging promise.
    const controller = new StagedRenderingController({
      abortSignal: null,
      abandonController: null,
      syncIO: SyncIOMode.AllowedInDynamic,
      finalStage: RenderStage.ShellRuntime,
    });
    const params = makeThenableParams({ slug: "post" });
    let settled = false;
    workUnitAsyncStorage.run(
      {
        type: "prerender-runtime",
        renderSignal: new AbortController().signal,
        stagedRendering: controller,
      },
      () => {
        void params.then(() => {
          settled = true;
        });
      },
    );
    controller.advanceStage(RenderStage.ShellRuntime);
    await delay(10);
    expect(settled).toBe(false);
  });

  it("reads a param named constructor synchronously, like Next.js", async () => {
    // Next.js doesn't reserve `constructor` (reflect-utils.ts wellKnownProperties).
    const params = makeThenableParams({ constructor: "c" });

    expect(Reflect.get(params, "constructor")).toBe("c");
    expect(Reflect.get(await params, "constructor")).toBe("c");
  });

  it("allows sync access to non-well-known params", () => {
    // eslint-disable-next-line unicorn/no-thenable
    const params = makeThenableParams({ slug: "post", then: "foo" });
    expect(params.slug).toBe("post");
  });

  it("protects Promise methods from shadowing so the object stays thenable", () => {
    // eslint-disable-next-line unicorn/no-thenable
    const params = makeThenableParams({ then: "foo", catch: "bar", finally: "baz" });

    expect(typeof params.then).toBe("function");
    expect(typeof params.catch).toBe("function");
    expect(typeof params.finally).toBe("function");
  });

  it("protects React Promise status from shadowing", () => {
    const params = makeThenableParams({ status: "ok" });

    // React uses `status` on Promises for introspection; it must not be
    // shadowed by a param of the same name. Use Reflect.get because the
    // type system omits well-known properties from the sync intersection.
    expect(Reflect.get(params, "status")).not.toBe("ok");
  });

  it("protects React Promise value and error from shadowing", () => {
    const params = makeThenableParams({ value: "foo", error: "bar" });

    // React may mutate resolved promises to attach `.value` and `.error`
    // for `use()` caching. Our Proxy must not return the param value for
    // these keys, or React would read the wrong value on re-render.
    expect(Reflect.get(params, "value")).not.toBe("foo");
    expect(Reflect.get(params, "error")).not.toBe("bar");
  });

  it("excludes well-known properties from enumeration", () => {
    /* eslint-disable unicorn/no-thenable */
    const params = makeThenableParams({
      slug: "post",
      then: "foo",
      catch: "bar",
      finally: "baz",
      status: "ok",
      value: "val",
      error: "err",
      toString: "str",
    });
    /* eslint-enable unicorn/no-thenable */

    const keys = Object.keys(params);
    expect(keys).toEqual(["slug"]);
  });

  it("makes well-known param values available after awaiting", async () => {
    /* eslint-disable unicorn/no-thenable */
    const params = makeThenableParams({
      slug: "post",
      then: "foo",
      catch: "bar",
      finally: "baz",
      status: "ok",
      value: "val",
      error: "err",
    });
    /* eslint-enable unicorn/no-thenable */

    const resolved = await params;
    expect(resolved.slug).toBe("post");
    expect(resolved.then).toBe("foo");
    expect(resolved.catch).toBe("bar");
    expect(resolved.finally).toBe("baz");
    expect(resolved.status).toBe("ok");
    expect(resolved.value).toBe("val");
    expect(resolved.error).toBe("err");
  });

  it("preserves catch-all array params through sync and awaited access", async () => {
    const params = makeThenableParams({ slug: ["a", "b"] });

    expect(Reflect.get(params, "slug")).toEqual(["a", "b"]);
    expect(Object.keys(params)).toEqual(["slug"]);
    expect(await params).toEqual({ slug: ["a", "b"] });
  });

  it("preserves empty params through sync keys and awaiting", async () => {
    const params = makeThenableParams({});

    expect(Object.keys(params)).toEqual([]);
    expect(await params).toEqual({});
  });

  it("reports direct param property access to an observer", () => {
    const observedKeys: string[][] = [];
    const params = makeThenableParams(
      { slug: "post" },
      {
        observeParamAccess(keys) {
          observedKeys.push([...keys]);
        },
      },
    );

    expect(params.slug).toBe("post");
    expect(observedKeys).toEqual([["slug"]]);
  });

  it("reports awaited params as an all-keys access", async () => {
    const observedKeys: string[][] = [];
    const params = makeThenableParams(
      { slug: "post", category: "news" },
      {
        observeParamAccess(keys) {
          observedKeys.push([...keys]);
        },
      },
    );

    await params;

    expect(observedKeys).toEqual([["slug", "category"]]);
  });

  // https://github.com/cloudflare/vinext/issues/3919
  it("rejects instead of throwing when an observer rejects the access", async () => {
    const accessError = new Error("dynamic API used");
    const params = makeThenableParams(
      { q: "a" },
      {
        observeParamAccess() {
          throw accessError;
        },
      },
    );

    // React counts a pending chunk before calling then(), so the callbacks
    // must settle rather than then() throwing.
    let thenResult: Promise<unknown> | undefined;
    const reason = await new Promise((resolve, reject) => {
      thenResult = params.then(() => reject(new Error("resolved")), resolve);
    });
    expect(reason).toBe(accessError);
    await expect(thenResult).resolves.toBeUndefined();
    await expect(params).rejects.toBe(accessError);
    await expect(params.catch((error: unknown) => error)).resolves.toBe(accessError);
    await expect(params.finally(() => {})).rejects.toBe(accessError);
  });

  it("fails a read of then when the observer rejects it, like Next.js", () => {
    const accessError = new Error("dynamic API used");
    const params = makeThenableParams(
      { q: "a" },
      {
        observeParamAccess() {},
        observeThenRead() {
          throw accessError;
        },
      },
    );

    expect(() => Reflect.get(params, "then")).toThrow(accessError);
    // catch and finally read then only when called, as on a native promise.
    expect(Reflect.get(params, "catch")).toBeTypeOf("function");
    expect(Reflect.get(params, "finally")).toBeTypeOf("function");
    expect(() => params.catch(() => {})).toThrow(accessError);
    expect(() => params.finally(() => {})).toThrow(accessError);
    expect(Reflect.get(params, "q")).toBe("a");
  });

  it("does not report React's thenable state as param access", async () => {
    let observed = 0;
    const params = makeThenableParams(
      { reason: "expired" },
      {
        observeParamAccess() {
          observed += 1;
          throw new Error("dynamic API used");
        },
      },
    );

    // React records a rejected thenable's state on the object itself and
    // reads it back after counting a pending chunk.
    const thenable = params as unknown as Record<string, unknown>;
    const rejection = new Error("rejected");
    thenable.status = "rejected";
    thenable.reason = rejection;

    expect(thenable.status).toBe("rejected");
    expect(thenable.reason).toBe(rejection);
    expect(observed).toBe(0);
    await expect(params).rejects.toThrow("dynamic API used");
  });

  it("reports destructured param property access to an observer", () => {
    const observedKeys: string[][] = [];
    const params = makeThenableParams(
      { slug: "post" },
      {
        observeParamAccess(keys) {
          observedKeys.push([...keys]);
        },
      },
    );

    const { slug } = params;

    expect(slug).toBe("post");
    expect(observedKeys).toEqual([["slug"]]);
  });

  it("suspends only fallback params during cacheComponents fallback-shell prerendering", () => {
    const state = createPprFallbackShellState({
      fallbackParamNames: ["slug"],
      routePattern: "/:locale/blog/:slug",
    });
    let thrown: unknown;

    runWithPprFallbackShellState(state, () => {
      const params = makeThenableParams({ locale: "en", slug: "[slug]" });

      expect(params.locale).toBe("en");
      expect(Object.keys(params)).toEqual(["locale", "slug"]);
      try {
        Reflect.get(params, "slug");
      } catch (error) {
        thrown = error;
      }
    });
    state.abortController.abort();

    expect(thrown).toBeDefined();
    expect(typeof (thrown as Promise<unknown>).then).toBe("function");
  });

  it("records URL data left to a hole, as Next.js's UrlData, only once read", () => {
    // dynamic-rendering-utils.ts:463-477 (v16.4.6): search params and
    // fallback params the shell leaves to a hole deopt the static prefetch.
    const state = createPprFallbackShellState({
      fallbackParamNames: ["slug"],
      routePattern: "/:locale/blog/:slug",
    });
    runWithPprFallbackShellState(state, () => {
      const params = makeThenableParams({ locale: "en", slug: "[slug]" });
      expect(params.locale).toBe("en");
      expect(state.hasUrlDataAccess).toBe(false);
      try {
        Reflect.get(params, "slug");
      } catch {
        // The read suspends.
      }
    });
    expect(state.hasUrlDataAccess).toBe(true);

    const searchState = createPprFallbackShellState({
      fallbackParamNames: [],
      routePattern: "/search",
    });
    runWithPprFallbackShellState(searchState, () => {
      const searchParams = makeThenableParams({}, undefined, { isSearchParams: true });
      void searchParams.then(() => {});
    });
    expect(searchState.hasUrlDataAccess).toBe(true);
    state.abortController.abort();
    searchState.abortController.abort();
  });

  it("never resolves awaited params that hold a fallback param, like Next.js", async () => {
    const observedKeys: string[][] = [];
    const state = createPprFallbackShellState({
      fallbackParamNames: ["slug"],
      routePattern: "/:locale/blog/:slug",
    });
    let settled = false;

    runWithPprFallbackShellState(state, () => {
      const params = makeThenableParams(
        { locale: "en", slug: "[slug]" },
        { observeParamAccess: (keys) => observedKeys.push([...keys]) },
      );
      void params.then(
        () => (settled = true),
        () => (settled = true),
      );
      expect(state.hasDynamicBoundary).toBe(true);
    });

    await delay(5);
    expect(settled).toBe(false);
    expect(observedKeys).toEqual([]);
    state.abortController.abort();
  });

  // Next.js's fallback params are a hanging promise that rejects once the
  // prerender aborts (server/dynamic-rendering-utils.ts `makeHangingPromise`).
  // A continuation user code leaves unhandled inside the render is dropped by
  // the unhandled-rejection filter (aborted-prerender-rejection.ts), as
  // Next.js's server/node-environment-extensions/unhandled-rejection.tsx does.
  it("rejects continuations of fallback params with the hanging-promise error once the shell aborts", async () => {
    const state = createPprFallbackShellState({
      fallbackParamNames: ["slug"],
      routePattern: "/:locale/blog/:slug",
    });
    let rejection: unknown;

    runWithPprFallbackShellState(state, () => {
      const params = makeThenableParams({ locale: "en", slug: "[slug]" });
      params
        .then((resolved) => resolved.slug)
        .catch((error: unknown) => {
          rejection = error;
        });
    });

    await delay(5);
    expect(rejection).toBeUndefined();
    state.abortController.abort();
    await delay(5);
    expect(rejection).toMatchObject({
      digest: "HANGING_PROMISE_REJECTION",
      route: "/:locale/blog/:slug",
      expression: "`params`",
    });
  });

  it("does not mark dynamic boundary until a fallback param is actually accessed", () => {
    const state = createPprFallbackShellState({
      fallbackParamNames: ["slug"],
      routePattern: "/:locale/blog/:slug",
    });

    runWithPprFallbackShellState(state, () => {
      const params = makeThenableParams({ locale: "en", slug: "[slug]" });
      expect(params.locale).toBe("en");
      expect(state.hasDynamicBoundary).toBe(false);

      try {
        Reflect.get(params, "slug");
      } catch {
        /* expected suspension */
      }
      expect(state.hasDynamicBoundary).toBe(true);
    });

    state.abortController.abort();
  });

  it("suspends on fallback param access even after the params object escapes the shell scope", () => {
    const state = createPprFallbackShellState({
      fallbackParamNames: ["slug"],
      routePattern: "/:locale/blog/:slug",
    });

    // Build the params object inside the shell scope, then read the fallback
    // key after the scope has exited. The object must still suspend against the
    // shell that produced it instead of silently leaking the `[slug]`
    // placeholder.
    const params = runWithPprFallbackShellState(state, () =>
      makeThenableParams({ locale: "en", slug: "[slug]" }),
    );

    expect(params.locale).toBe("en");

    let thrownFromGet: unknown;
    try {
      Reflect.get(params, "slug");
    } catch (error) {
      thrownFromGet = error;
    }
    expect(thrownFromGet).toBeDefined();
    expect(typeof (thrownFromGet as Promise<unknown>).then).toBe("function");

    // The `getOwnPropertyDescriptor` trap must suspend identically — its getter
    // throws the same hanging promise instead of falling through to `undefined`
    // — so both traps agree on the out-of-scope path.
    const descriptor = Object.getOwnPropertyDescriptor(params, "slug");
    expect(typeof descriptor?.get).toBe("function");
    let thrownFromDescriptor: unknown;
    try {
      descriptor?.get?.();
    } catch (error) {
      thrownFromDescriptor = error;
    }
    expect(thrownFromDescriptor).toBeDefined();
    expect(typeof (thrownFromDescriptor as Promise<unknown>).then).toBe("function");

    state.abortController.abort();
  });

  it("re-derives fallback suspension against the live controller after a phase transition", async () => {
    const state = createPprFallbackShellState({
      fallbackParamNames: ["slug"],
      routePattern: "/:locale/blog/:slug",
    });

    const params = runWithPprFallbackShellState(state, () =>
      makeThenableParams({ locale: "en", slug: "[slug]" }),
    );

    // Warmup access throws a hanging promise wired to the warmup controller.
    let warmupPromise: Promise<unknown> | undefined;
    try {
      Reflect.get(params, "slug");
    } catch (error) {
      warmupPromise = error as Promise<unknown>;
    }
    expect(warmupPromise).toBeDefined();
    const warmupController = state.abortController;

    // Transition to the final render — this swaps in a fresh AbortController.
    preparePprFallbackShellFinalRender(state);
    expect(state.abortController).not.toBe(warmupController);

    // Final-phase access must throw a *new* hanging promise wired to the live
    // (final) controller, not the memoized warmup promise bound to the dead
    // signal the lifecycle will never abort again.
    let finalPromise: Promise<unknown> | undefined;
    try {
      Reflect.get(params, "slug");
    } catch (error) {
      finalPromise = error as Promise<unknown>;
    }
    expect(finalPromise).toBeDefined();
    expect(finalPromise).not.toBe(warmupPromise);

    // The warmup's abort leaves the final-phase suspension pending; only the
    // live controller's abort rejects it, as Next.js's hanging promise
    // rejects with its own render's signal (dynamic-rendering-utils.ts).
    let finalRejection: unknown;
    finalPromise?.catch((error: unknown) => {
      finalRejection = error;
    });
    warmupPromise?.catch(() => {});
    warmupController.abort();
    await delay(5);
    expect(finalRejection).toBeUndefined();
    state.abortController.abort();
    await delay(5);
    expect(finalRejection).toMatchObject({ digest: "HANGING_PROMISE_REJECTION" });
  });

  it("Object.keys(params) does not mark dynamic boundary before fallback param access", () => {
    const state = createPprFallbackShellState({
      fallbackParamNames: ["slug"],
      routePattern: "/:locale/blog/:slug",
    });

    runWithPprFallbackShellState(state, () => {
      const params = makeThenableParams({ locale: "en", slug: "[slug]" });
      Object.keys(params);
      expect(state.hasDynamicBoundary).toBe(false);
    });

    state.abortController.abort();
  });

  it("leaves a document shell's search params to a hole, like Next.js", async () => {
    const observedKeys: string[][] = [];
    const state = createPprFallbackShellState({ fallbackParamNames: [], routePattern: "/search" });
    let settled = false;

    runWithPprFallbackShellState(state, () => {
      const searchParams = makeThenableParams(
        {},
        { observeParamAccess: (keys) => observedKeys.push([...keys]) },
        { isSearchParams: true },
      );
      expect(state.hasDynamicBoundary).toBe(false);
      void searchParams.then(
        () => (settled = true),
        () => (settled = true),
      );
      expect(state.hasDynamicBoundary).toBe(true);
      let thrown: unknown;
      try {
        Reflect.get(searchParams, "q");
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Promise);
    });

    await delay(5);
    expect(settled).toBe(false);
    // A hole, not a dynamic read of the shell.
    expect(observedKeys).toEqual([]);
    state.abortController.abort();
  });

  it("renders a runtime prefetch's search params", async () => {
    const state = createPprFallbackShellState({
      fallbackParamNames: [],
      isRuntimePrefetch: true,
      routePattern: "/search",
    });

    const searchParams = runWithPprFallbackShellState(state, () =>
      makeThenableParams({ q: "1" }, undefined, { isSearchParams: true }),
    );

    await expect(searchParams).resolves.toEqual({ q: "1" });
  });
});

describe("vary params", () => {
  function recordVaryParams(routePattern: string, read: () => unknown): Promise<string[]> {
    const varyParams = new Set<string>();
    const state = createPprFallbackShellState({ fallbackParamNames: [], routePattern, varyParams });
    return Promise.resolve(runWithPprFallbackShellState(state, read)).then(() => [...varyParams]);
  }

  // Like Next.js's `createVaryingParams`, a render varies on the params it reads.
  it("records the params a render reads, synchronously or awaited", async () => {
    await expect(
      recordVaryParams("/shop/:category/:item", () => {
        const params = makeThenableParams({ category: "a", item: "b" });
        return params.category;
      }),
    ).resolves.toEqual(["category"]);
    await expect(
      recordVaryParams("/shop/:category/:item", async () => {
        const params = await makeThenableParams({ category: "a", item: "b" });
        return "item" in params;
      }),
    ).resolves.toEqual(["item"]);
    await expect(
      recordVaryParams("/shop/:category/:item", async () => {
        await makeThenableParams({ category: "a", item: "b" });
      }),
    ).resolves.toEqual([]);
  });

  it("records every param, and an absent optional catch-all, when a render enumerates them", async () => {
    await expect(
      recordVaryParams("/docs/:section/:slug*", async () => {
        Object.keys(await makeThenableParams({ section: "a" }));
      }),
    ).resolves.toEqual(["section", "slug"]);
  });

  it("records search params as `?`", async () => {
    await expect(
      recordVaryParams("/search", () => {
        const searchParams = makeThenableParams({ q: "1" }, undefined, { isSearchParams: true });
        // Like Next.js's prerender, the shell leaves the read to a hole.
        expect(() => Reflect.get(searchParams, "missing")).toThrow();
      }),
    ).resolves.toEqual(["?"]);
  });

  // Like Next.js's static prefetch, a static shell leaves its search params to
  // holes. Otherwise a complete shell would commit the empty query's answer to
  // every query string that reuses it.
  it("leaves a static shell's `in`, own-property and enumeration reads of search params to holes", () => {
    const state = createPprFallbackShellState({
      fallbackParamNames: [],
      routePattern: "/search",
      varyParams: new Set(),
    });
    runWithPprFallbackShellState(state, () => {
      const searchParams = makeThenableParams({}, undefined, { isSearchParams: true });
      expect(() => "q" in searchParams).toThrow();
      expect(() => Object.hasOwn(searchParams, "q")).toThrow();
      expect(state.hasDynamicBoundary).toBe(true);
    });

    const enumerated = createPprFallbackShellState({
      fallbackParamNames: [],
      routePattern: "/search",
      varyParams: new Set(),
    });
    runWithPprFallbackShellState(enumerated, () => {
      const searchParams = makeThenableParams({}, undefined, { isSearchParams: true });
      expect(Object.keys(searchParams)).toEqual([]);
      expect(enumerated.hasDynamicBoundary).toBe(true);
    });
    state.abortController.abort();
    enumerated.abortController.abort();
  });

  // Each segment's prefetch response varies on the params its own elements
  // read (server/app-segment-data.ts), as Next.js tracks them per segment.
  it("records each element's param reads apart, and untracked reads for every element", () => {
    const state = createPprFallbackShellState({
      fallbackParamNames: [],
      routePattern: "/:locale/blog/:slug",
      varyParams: new Set(),
    });
    runWithPprFallbackShellState(state, () => {
      const layoutParams = makeThenableParams({ locale: "en", slug: "post" }, undefined, {
        elementId: "layout:/[locale]",
      });
      expect(layoutParams.locale).toBe("en");
      // A layout that never reads its params still has a tracked element.
      void makeThenableParams({ locale: "en", slug: "post" }, undefined, {
        elementId: "layout:/[locale]/blog",
      });
      const pageParams = makeThenableParams({ locale: "en", slug: "post" }, undefined, {
        elementId: "__PAGE__",
      });
      expect(pageParams.slug).toBe("post");
      const untracked = makeThenableParams({ locale: "en", slug: "post" });
      expect(untracked.slug).toBe("post");
    });

    expect(state.varyParamsByElement).toEqual(
      new Map([
        ["layout:/[locale]", new Set(["locale"])],
        ["layout:/[locale]/blog", new Set()],
        ["__PAGE__", new Set(["slug"])],
        // Registered up front: a route with static metadata reads nothing.
        ["__HEAD__", new Set()],
      ]),
    );
    expect(state.unattributedVaryParams).toEqual(new Set(["slug"]));
    // The whole shell still varies on everything read.
    expect(state.varyParams).toEqual(new Set(["locale", "slug"]));
    state.abortController.abort();
  });
});
