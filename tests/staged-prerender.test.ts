import { describe, expect, it } from "vite-plus/test";
import { Suspense, createElement } from "react";
import {
  runInSequentialTasks,
  runInSequentialTasksWithMode,
} from "../packages/vinext/src/shims/internal/sequential-tasks.js";
import { makeHangingPromise } from "../packages/vinext/src/shims/internal/make-hanging-promise.js";
import {
  installAbortedPrerenderRejectionFilter,
  isRejectionFromAbortedPrerender,
} from "../packages/vinext/src/shims/internal/aborted-prerender-rejection.js";
import {
  createSyncIOClientError,
  createSyncIOError,
  isPrerenderInterruptedError,
  runWithoutSyncIOTracking,
  trackSyncIO,
  withoutSyncIOTracking,
} from "../packages/vinext/src/shims/internal/sync-io.js";
import {
  workUnitAsyncStorage,
  type PrerenderStore,
} from "../packages/vinext/src/shims/internal/work-unit-async-storage.js";
import { runInWorkStoreScope } from "../packages/vinext/src/shims/internal/work-store-scope.js";
import {
  RenderStage,
  StagedRenderingController,
  SyncIOMode,
} from "../packages/vinext/src/shims/internal/staged-rendering.js";
import {
  createHangingInputAbortSignal,
  createStagedPrerenderCacheTasks,
  trackStagedPrerenderCacheTask,
} from "../packages/vinext/src/shims/internal/staged-prerender-cache-tasks.js";
import {
  runStagedPrerender,
  trackStreamCompletion,
} from "../packages/vinext/src/server/app-page-staged-prerender.js";
import {
  createPprFallbackShellState,
  cutOffPprFallbackShellFinalRender,
  preparePprFallbackShellFinalRender,
  beginPprFallbackShellFinalRender,
  runWithPprFallbackShellState,
  trackPprFallbackShellCacheTask,
} from "../packages/vinext/src/shims/ppr-fallback-shell.js";

const nextTask = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function prerenderStore(overrides: Partial<PrerenderStore> = {}): PrerenderStore {
  return {
    type: "prerender",
    renderSignal: new AbortController().signal,
    route: "/page",
    ...overrides,
  };
}

// Ported from Next.js: app-render-render-utils.ts (runInSequentialTasks).
describe("runInSequentialTasks", () => {
  it("runs each function in its own task, back to back, and resolves with the first's result", async () => {
    const order: string[] = [];
    const result = runInSequentialTasks(
      () => {
        order.push("first");
        // A timer the work schedules lands after the whole group.
        setTimeout(() => order.push("user timer"), 0);
        void Promise.resolve().then(() => order.push("first microtask"));
        return "value";
      },
      () => order.push("second"),
      () => order.push("third"),
    );
    await expect(result).resolves.toBe("value");
    await nextTask();
    expect(order).toEqual(["first", "first microtask", "second", "third", "user timer"]);
  });

  it("rejects and skips the remaining tasks when one throws", async () => {
    const ran: string[] = [];
    const result = runInSequentialTasks(
      () => ran.push("first"),
      () => {
        throw new Error("stage failed");
      },
      () => ran.push("third"),
    );
    await expect(result).rejects.toThrow("stage failed");
    await nextTask();
    expect(ran).toEqual(["first"]);
  });

  // workerd fires one timer per event-loop turn (timer-queue.c++
  // armNextTimeout), so I/O could land between two stage timers. The
  // single-task group used outside Node runs every stage in one task.
  it("runs a single-task group's stages in one task, with I/O landing after the group", async () => {
    const order: string[] = [];
    const result = runInSequentialTasksWithMode(
      "single-task",
      () => {
        order.push("first");
        // Stands in for an I/O completion: a macrotask queued by a stage.
        setTimeout(() => order.push("io"), 0);
        setImmediate(() => order.push("immediate"));
        // A cascade of promise hops a stage releases settles before the next.
        let chain = Promise.resolve();
        for (let hop = 0; hop < 50; hop++) chain = chain.then(() => {});
        void chain.then(() => order.push("first cascade"));
        return "value";
      },
      () => order.push("second"),
      () => order.push("third"),
    );
    await expect(result).resolves.toBe("value");
    expect(order).toEqual(["first", "first cascade", "second", "third"]);
    await nextTask();
    await nextTask();
    expect(order.slice(4).sort()).toEqual(["immediate", "io"]);
  });

  it("stops a single-task group's remaining stages when one throws", async () => {
    const ran: string[] = [];
    const result = runInSequentialTasksWithMode(
      "single-task",
      () => ran.push("first"),
      () => {
        throw new Error("stage failed");
      },
      () => ran.push("third"),
    );
    await expect(result).rejects.toThrow("stage failed");
    await nextTask();
    expect(ran).toEqual(["first"]);
  });
});

// Ported from Next.js: dynamic-rendering-utils.ts (HangingPromiseRejectionError).
describe("makeHangingPromise", () => {
  it("rejects with Next.js's message and digest once the prerender is aborted", async () => {
    const controller = new AbortController();
    const promise = makeHangingPromise(controller.signal, "/blog/[slug]", "`params`");
    controller.abort();
    await expect(promise).rejects.toMatchObject({
      digest: "HANGING_PROMISE_REJECTION",
      message:
        'During prerendering, `params` rejects when the prerender is complete. Typically these errors are handled by React but if you move `params` to a different context by using `setTimeout`, `after`, or similar functions you may observe this error and you should handle it in that context. This occurred at route "/blog/[slug]".',
    });
  });

  it("leaves a derived promise's rejection to the aborted-prerender filter", async () => {
    const controller = new AbortController();
    const store = prerenderStore({ renderSignal: controller.signal });
    const reason = await workUnitAsyncStorage.run(store, async () => {
      const derived = makeHangingPromise(controller.signal, "/page", "`cookies()`").then(
        () => "never",
      );
      controller.abort();
      return derived.catch((error: unknown) => error);
    });
    // Reported in the render's context, the rejection is dropped, as
    // Next.js's unhandled-rejection filter drops it.
    expect(workUnitAsyncStorage.run(store, () => isRejectionFromAbortedPrerender(reason))).toBe(
      true,
    );
    expect(isRejectionFromAbortedPrerender(reason)).toBe(false);
  });

  it("filters through one leading listener and delegates the rest, as Next.js does", () => {
    // makeHangingPromise installed the filter in the test above.
    installAbortedPrerenderRejectionFilter();
    const [filter, ...rest] = process.listeners("unhandledRejection");
    const seen: unknown[] = [];
    const listener = (reason: unknown) => {
      seen.push(reason);
    };
    // Calling the filter delegates to every queued listener, the test
    // runner's too, which would report "live" as a real unhandled rejection.
    // So the queue holds only this test's listener while it runs.
    process.removeAllListeners("unhandledRejection");
    process.on("unhandledRejection", listener);
    try {
      // The queue was emptied, not the filter; the listener joined behind it.
      expect(process.listeners("unhandledRejection")).toEqual([filter, listener]);
      const controller = new AbortController();
      controller.abort();
      const promise = Promise.resolve();
      workUnitAsyncStorage.run(prerenderStore({ renderSignal: controller.signal }), () =>
        filter("aborted", promise),
      );
      expect(seen).toEqual([]);
      const live = new AbortController();
      workUnitAsyncStorage.run(prerenderStore({ renderSignal: live.signal }), () =>
        filter("live", promise),
      );
      expect(seen).toEqual(["live"]);
    } finally {
      process.off("unhandledRejection", listener);
      for (const other of rest) {
        process.on("unhandledRejection", other as NodeJS.UnhandledRejectionListener);
      }
    }
    expect(process.listeners("unhandledRejection")).toEqual([filter, ...rest]);
  });

  it("drops a warmup shell's hanging rejection after the final render replaced its controller", () => {
    const state = createPprFallbackShellState({ fallbackParamNames: [], routePattern: "/page" });
    const hanging = Object.assign(new Error("hanging"), { digest: "HANGING_PROMISE_REJECTION" });
    preparePprFallbackShellFinalRender(state);
    runWithPprFallbackShellState(state, () => {
      expect(isRejectionFromAbortedPrerender(hanging)).toBe(true);
      expect(isRejectionFromAbortedPrerender(new Error("real"))).toBe(false);
    });
  });
});

// Ported from Next.js: node-environment-extensions/io-utils.tsx and
// dynamic-rendering.ts (abortOnSynchronousPlatformIOAccess).
describe("sync IO tracking", () => {
  it("aborts a final prerender and records Next.js's error", () => {
    const controller = new AbortController();
    const errors: Error[] = [];
    const store = prerenderStore({ controller, onSyncIO: (error) => errors.push(error) });
    runInWorkStoreScope(() =>
      workUnitAsyncStorage.run(store, () => trackSyncIO("`Math.random()`", "random")),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toBe(createSyncIOError("/page", "`Math.random()`", "random").message);
    expect(controller.signal.aborted).toBe(true);
    expect(isPrerenderInterruptedError(controller.signal.reason)).toBe(true);
  });

  it("aborts a client prerender with the client error", () => {
    const controller = new AbortController();
    const errors: Error[] = [];
    const store: PrerenderStore = {
      type: "prerender-client",
      renderSignal: controller.signal,
      route: "/page",
      controller,
      onSyncIO: (error) => errors.push(error),
    };
    runInWorkStoreScope(() =>
      workUnitAsyncStorage.run(store, () => trackSyncIO("`new Date()`", "time")),
    );
    expect(errors[0].message).toBe(
      createSyncIOClientError("/page", "`new Date()`", "time").message,
    );
    expect(controller.signal.aborted).toBe(true);
  });

  it("halts the HTML prerender on client sync IO, keeping the prelude and postponing the rest", async () => {
    const { prerender } = await import("react-dom/static");
    const { runWithClientSyncIOTracking } =
      await import("../packages/vinext/src/server/app-ssr-sync-io.js");
    const pending = new Promise<never>(() => {});
    function Pending(): never {
      throw pending;
    }
    function Clock() {
      trackSyncIO("`new Date()`", "time");
      return createElement("p", null, "clock");
    }
    const root = createElement(
      "div",
      null,
      createElement("h1", null, "outside"),
      createElement(Suspense, { fallback: createElement("p", null, "loading") }, [
        createElement(Pending, { key: "pending" }),
      ]),
      createElement(Suspense, { fallback: createElement("p", null, "loading") }, [
        createElement(Clock, { key: "clock" }),
      ]),
    );
    const controller = new AbortController();
    const result = await runInWorkStoreScope(() =>
      workUnitAsyncStorage.run(prerenderStore(), () =>
        runWithClientSyncIOTracking(controller, undefined, (signal) =>
          prerender(root, { signal, onError: () => {} }),
        ),
      ),
    );
    const html = await new Response(result.prelude).text();
    expect(controller.signal.aborted).toBe(true);
    // A halt, as Next.js's final client prerender: the shell is kept and
    // the unfinished boundary is postponed, not marked client-rendered
    // (`<!--$!-->`) as an aborted renderToReadableStream would.
    expect(html).toContain("outside");
    expect(html).not.toContain("<!--$!-->");
    expect(result.postponed).not.toBeNull();
  });

  // Ported from Next.js: test/e2e/app-dir/ensure-static-navigation-runtime
  // ("client-only IO"): a Client Component's `use(io())` in the build's HTML
  // render. Next.js aborts the final client prerender with the server one.
  it("tells a client prerender's owner about input that never settles", async () => {
    const { runWithClientSyncIOTracking } =
      await import("../packages/vinext/src/server/app-ssr-sync-io.js");
    const { io } = await import("../packages/vinext/src/shims/cache.js");
    const controller = new AbortController();
    let hangs = 0;
    const pending = runInWorkStoreScope(() =>
      workUnitAsyncStorage.run(prerenderStore(), () =>
        runWithClientSyncIOTracking(
          controller,
          undefined,
          () => io(),
          undefined,
          () => hangs++,
        ),
      ),
    );
    // `use(io())` in a Client Component: the owner ends the HTML render, as
    // Next.js aborts its final client prerender, which rejects the promise.
    expect(hangs).toBe(1);
    controller.abort();
    await expect(pending).rejects.toThrow();
  });

  it("ignores a prospective render, untracked framework work and a render that turned dynamic", () => {
    const controller = new AbortController();
    const errors: Error[] = [];
    // No controller: a prospective render.
    runInWorkStoreScope(() =>
      workUnitAsyncStorage.run(prerenderStore(), () => trackSyncIO("`Date.now()`", "time")),
    );
    const store = prerenderStore({ controller, onSyncIO: (error) => errors.push(error) });
    runInWorkStoreScope(() =>
      workUnitAsyncStorage.run(store, () =>
        runWithoutSyncIOTracking(() => trackSyncIO("`Date.now()`", "time")),
      ),
    );
    runInWorkStoreScope(() =>
      workUnitAsyncStorage.run({ ...store, isSyncIOTracked: () => false }, () =>
        trackSyncIO("`Date.now()`", "time"),
      ),
    );
    // Outside the work store, as a Pages render under an App prerender.
    workUnitAsyncStorage.run(store, () => trackSyncIO("`Date.now()`", "time"));
    expect(errors).toEqual([]);
    expect(controller.signal.aborted).toBe(false);
  });

  it("runs a cache handler's methods untracked", async () => {
    const controller = new AbortController();
    const store = prerenderStore({ controller, onSyncIO: () => {} });
    const handler = {
      stamps: 0,
      async get() {
        this.stamps++;
        trackSyncIO("`Date.now()`", "time");
        return null;
      },
    };
    await runInWorkStoreScope(() =>
      workUnitAsyncStorage.run(store, () => withoutSyncIOTracking(handler).get()),
    );
    expect(handler.stamps).toBe(1);
    expect(controller.signal.aborted).toBe(false);
  });

  it("interrupts a staged prerender's current stage", () => {
    const controller = new AbortController();
    const stagedRendering = new StagedRenderingController({
      abortSignal: controller.signal,
      abandonController: null,
      syncIO: SyncIOMode.AllowedInDynamic,
      finalStage: RenderStage.Static,
    });
    stagedRendering.advanceStage(RenderStage.ShellStatic);
    const store = prerenderStore({ controller, stagedRendering, onSyncIO: () => {} });
    runInWorkStoreScope(() =>
      workUnitAsyncStorage.run(store, () => trackSyncIO("`crypto.randomUUID()`", "crypto")),
    );
    expect(stagedRendering.getSyncInterruptReason()?.message).toContain("crypto.randomUUID()");
    expect(controller.signal.aborted).toBe(true);
  });
});

// Ported from Next.js: app-render.tsx (prerenderToStream's final prerender,
// staged with runInSequentialTasks and aborted after its last stage).
describe("runStagedPrerender", () => {
  function stage(
    render: () => Promise<unknown>,
    options: { waitsForCacheTasks?: boolean } = {},
  ): Promise<{ cutOff: boolean; result: unknown }> {
    return workUnitAsyncStorage.run(prerenderStore(), async () => {
      let done = false;
      let cutOff = false;
      const staged = runStagedPrerender({
        render: () =>
          render().then((value) => {
            done = true;
            return value;
          }),
        isComplete: () => done,
        onTaskBoundary: () => {
          cutOff = true;
        },
        controller: new AbortController(),
        onSyncIO: () => {},
        waitsForCacheTasks: options.waitsForCacheTasks ?? true,
      });
      expect(staged).not.toBeNull();
      const result = await staged!;
      await nextTask();
      return { cutOff, result };
    });
  }

  it("keeps a render that finishes in microtasks", async () => {
    const { cutOff } = await stage(async () => {
      await Promise.resolve();
      return "static";
    });
    expect(cutOff).toBe(false);
  });

  it("cuts off a render still waiting on a task, as Next.js's parallel/task route", async () => {
    const { cutOff } = await stage(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(cutOff).toBe(true);
  });

  it("waits for a pending cache read before deciding", async () => {
    const { cutOff } = await stage(() =>
      trackStagedPrerenderCacheTask(
        () => new Promise((resolve) => setTimeout(() => resolve("cached"), 5)),
      ),
    );
    expect(cutOff).toBe(false);
  });

  it("only stages a Cache Components prerender", () => {
    const staged = workUnitAsyncStorage.run({ type: "prerender-legacy" }, () =>
      runStagedPrerender({
        render: () => null,
        isComplete: () => true,
        onTaskBoundary: () => {},
        controller: new AbortController(),
        onSyncIO: () => {},
        waitsForCacheTasks: true,
      }),
    );
    expect(staged).toBeNull();
  });
});

// Ported from Next.js: dynamic-rendering.ts (createHangingInputAbortSignal).
// Next.js runs "use cache: private" in a runtime prerender only once the
// session stage is released (use-cache-wrapper.ts:2202-2214, v16.4.6), so a
// runtime prefetch's shell counts what it renders as session data.
describe('"use cache: private" in a runtime prerender', () => {
  it("waits for the session data stage before running", async () => {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const controller = new StagedRenderingController({
      abortSignal: null,
      abandonController: null,
      syncIO: SyncIOMode.AllowedInDynamic,
      finalStage: RenderStage.PrefetchRuntime,
    });
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        runs++;
        return "session";
      },
      "test:staged-private",
      "private",
    );
    const result = workUnitAsyncStorage.run(
      {
        type: "prerender-runtime",
        renderSignal: new AbortController().signal,
        stagedRendering: controller,
      },
      () => cached(),
    );
    await nextTask();
    expect(runs).toBe(0);

    controller.advanceStage(RenderStage.Static);
    await nextTask();
    expect(runs).toBe(0);

    controller.advanceStage(RenderStage.ShellRuntime);
    await expect(result).resolves.toBe("session");
    expect(runs).toBe(1);
  });
});

describe("createHangingInputAbortSignal", () => {
  it("aborts a tick after a staged final prerender reaches its final stage", async () => {
    const stagedRendering = new StagedRenderingController({
      abortSignal: null,
      abandonController: null,
      syncIO: SyncIOMode.AllowedInDynamic,
      finalStage: RenderStage.Static,
    });
    const signal = workUnitAsyncStorage.run(prerenderStore({ stagedRendering }), () =>
      createHangingInputAbortSignal(),
    );
    expect(signal).toBeDefined();
    stagedRendering.advanceStage(RenderStage.NavigationStatic);
    await nextTask();
    expect(signal!.aborted).toBe(false);
    stagedRendering.advanceStage(RenderStage.Static);
    await nextTask();
    expect(signal!.aborted).toBe(true);
  });

  it("is undefined outside a staged final prerender", () => {
    expect(
      workUnitAsyncStorage.run(prerenderStore(), () => createHangingInputAbortSignal()),
    ).toBeUndefined();
    expect(createHangingInputAbortSignal()).toBeUndefined();
  });
});

// Ported from Next.js: use-cache-wrapper.ts (`generateCacheEntry` decodes the
// arguments from an iterable it keeps open until the prerender ends, "we
// don't want to reject with Error: Connection closed") and
// test/e2e/app-dir/fallback-shells (a cached function given `params` it
// can't encode in the shell).
describe('"use cache" with an input still pending at the final stage', () => {
  async function callWithInput(input: Promise<string>) {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const stagedRendering = new StagedRenderingController({
      abortSignal: null,
      abandonController: null,
      syncIO: SyncIOMode.AllowedInDynamic,
      finalStage: RenderStage.Static,
    });
    const render = new AbortController();
    const cacheTasks = createStagedPrerenderCacheTasks();
    let runs = 0;
    const cached = registerCachedFunction(
      async (value: Promise<string>) => {
        runs++;
        return `cached ${await value}`;
      },
      `test:hanging-input:${Math.random()}`,
      "",
    );
    const result = workUnitAsyncStorage.run(
      prerenderStore({ renderSignal: render.signal, stagedRendering, cacheTasks }),
      () => cached(input),
    );
    let outcome: { value?: unknown; error?: unknown } | "pending" = "pending";
    result.then(
      (value) => (outcome = { value }),
      (error: unknown) => (outcome = { error }),
    );
    stagedRendering.advanceStage(RenderStage.Static);
    for (let i = 0; i < 10; i++) await nextTask();
    return { render, cacheTasks, getRuns: () => runs, getOutcome: () => outcome };
  }

  it("hangs until the prerender ends, without failing or holding the task boundary", async () => {
    const { render, cacheTasks, getRuns, getOutcome } = await callWithInput(
      new Promise<string>(() => {}),
    );
    // Not "Error: Connection closed." from decoding a reply without its part.
    expect(getOutcome()).toBe("pending");
    expect(getRuns()).toBe(0);
    expect(cacheTasks.pending).toBe(0);
    render.abort();
    await nextTask();
    const outcome = getOutcome();
    expect(outcome).not.toBe("pending");
    expect((outcome as { error?: Error }).error?.name).toBe("HangingPromiseRejectionError");
  });

  it("runs a call whose inputs were encoded before the final stage", async () => {
    const { cacheTasks, getOutcome } = await callWithInput(Promise.resolve("value"));
    expect(getOutcome()).toEqual({ value: "cached value" });
    expect(cacheTasks.pending).toBe(0);
  });
});

// Ported from Next.js: test/e2e/app-dir/segment-cache/prefetch-runtime,
// /errors/sync-io-after-runtime-api/quickly-expiring-public-cache. Its build
// failed on the sync IO after `await publicCache()` with cacheLife('seconds').
describe('a short-lived "use cache" in a static prerender', () => {
  async function callWithLife(profile: string) {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const { cacheLife } = await import("../packages/vinext/src/shims/cache.js");
    const stagedRendering = new StagedRenderingController({
      abortSignal: null,
      abandonController: null,
      syncIO: SyncIOMode.AllowedInDynamic,
      finalStage: RenderStage.Static,
    });
    const render = new AbortController();
    const cacheTasks = createStagedPrerenderCacheTasks();
    let runs = 0;
    const cached = registerCachedFunction(
      async () => {
        cacheLife(profile);
        runs++;
        return "cached";
      },
      `test:short-lived:${profile}:${Math.random()}`,
      "",
    );
    const result = workUnitAsyncStorage.run(
      prerenderStore({ renderSignal: render.signal, stagedRendering, cacheTasks }),
      () => cached(),
    );
    let outcome: { value?: unknown; error?: unknown } | "pending" = "pending";
    result.then(
      (value) => (outcome = { value }),
      (error: unknown) => (outcome = { error }),
    );
    stagedRendering.advanceStage(RenderStage.Static);
    for (let i = 0; i < 10; i++) await nextTask();
    return { render, cacheTasks, getRuns: () => runs, getOutcome: () => outcome };
  }

  it("is a hole: the caller never resumes in the shell, so its sync IO never runs", async () => {
    const { render, cacheTasks, getRuns, getOutcome } = await callWithLife("seconds");
    // Like Next.js's `prerender-dynamic` result: the value is still computed
    // and stored for requests, but the prerender gets a hanging promise.
    expect(getRuns()).toBe(1);
    expect(getOutcome()).toBe("pending");
    expect(cacheTasks.pending).toBe(0);
    render.abort();
    await nextTask();
    const outcome = getOutcome();
    expect((outcome as { error?: Error }).error?.name).toBe("HangingPromiseRejectionError");
  });

  it("keeps a cache that lives long enough", async () => {
    const { getOutcome } = await callWithLife("hours");
    expect(getOutcome()).toEqual({ value: "cached" });
  });
});

describe("trackStreamCompletion", () => {
  it("knows the stream ended before anything reads it", async () => {
    const tracked = trackStreamCompletion(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2]));
          controller.close();
        },
      }),
    );
    await nextTask();
    expect(tracked.isComplete()).toBe(true);
    expect(new Uint8Array(await new Response(tracked.stream).arrayBuffer())).toEqual(
      new Uint8Array([1, 2]),
    );
  });
});

describe("cutOffPprFallbackShellFinalRender", () => {
  it("leaves a still-pending final render out as a hole and aborts it", async () => {
    const state = createPprFallbackShellState({ fallbackParamNames: [], routePattern: "/page" });
    preparePprFallbackShellFinalRender(state);
    beginPprFallbackShellFinalRender(state);
    cutOffPprFallbackShellFinalRender(state, () => false);
    expect(state.hasDynamicBoundary).toBe(true);
    // The abort waits for the shell's cache-ready settle, a few tasks.
    for (let i = 0; i < 8 && !state.reactAbortController.signal.aborted; i++) await nextTask();
    expect(state.reactAbortController.signal.aborted).toBe(true);
  });

  it("keeps a final render that completed", () => {
    const state = createPprFallbackShellState({ fallbackParamNames: [], routePattern: "/page" });
    preparePprFallbackShellFinalRender(state);
    cutOffPprFallbackShellFinalRender(state, () => true);
    expect(state.hasDynamicBoundary).toBe(false);
  });

  it("decides once the shell's cache reads settled", async () => {
    const state = createPprFallbackShellState({ fallbackParamNames: [], routePattern: "/page" });
    preparePprFallbackShellFinalRender(state);
    beginPprFallbackShellFinalRender(state);
    let done = false;
    const read = runWithPprFallbackShellState(state, () =>
      trackPprFallbackShellCacheTask(
        () => new Promise<void>((resolve) => setTimeout(resolve, 5)),
        "default",
      ),
    );
    cutOffPprFallbackShellFinalRender(state, () => done);
    expect(state.hasDynamicBoundary).toBe(false);
    await read;
    // The render finished once its cache read came back.
    done = true;
    await nextTask();
    await nextTask();
    expect(state.hasDynamicBoundary).toBe(false);
    expect(state.reactAbortController.signal.aborted).toBe(false);
  });
});
