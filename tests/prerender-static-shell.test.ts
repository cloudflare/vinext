/**
 * The lifetime of a Cache Components build prerender's static shell
 * validation: what suspends while the page render validates, when the render
 * stops waiting and aborts, and what happens to work that outlives it.
 *
 * Ported from Next.js: packages/next/src/server/use-cache/use-cache-wrapper.ts
 * (a cache read begins after its arguments are encoded).
 */
import { describe, expect, it } from "vite-plus/test";
import {
  beginPrerenderStaticShellHtml,
  beginPrerenderStaticShellRender,
  continuePrerenderStaticShellRender,
  deferPrerenderStaticShellRequestApiBailout,
  disposePrerenderStaticShellOwner,
  isInPrerenderStaticShellRender,
  notePrerenderStaticShellActivity,
  runInPrerenderStaticShellRender,
  runOutsidePrerenderStaticShellRender,
  runWithPrerenderStaticShellOwner,
  suspendForPrerenderStaticShell,
  suspendForPrerenderStaticShellOnCallerRead,
  trackPrerenderStaticShellCallerRead,
  trackPrerenderStaticShellModuleLoad,
  trackPrerenderStaticShellTask,
  type PrerenderStaticShellHtml,
  type PrerenderStaticShellOwner,
  type PrerenderStaticShellRender,
} from "../packages/vinext/src/shims/prerender-static-shell.js";

function startRender(): { owner: PrerenderStaticShellOwner; render: PrerenderStaticShellRender } {
  const owner: PrerenderStaticShellOwner = { render: null, fail: () => {} };
  const render = runWithPrerenderStaticShellOwner(owner, () =>
    beginPrerenderStaticShellRender("/page"),
  );
  if (!render) throw new Error("expected a static shell render");
  return { owner, render };
}

function beginHtml(owner: PrerenderStaticShellOwner): PrerenderStaticShellHtml {
  const html = runWithPrerenderStaticShellOwner(owner, beginPrerenderStaticShellHtml);
  if (!html) throw new Error("expected the HTML render's validation");
  return html;
}

function aborted(render: PrerenderStaticShellRender, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (render.abortController.signal.aborted) return resolve(true);
    const timer = setTimeout(() => resolve(false), timeoutMs);
    render.abortController.signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

async function withStaticPageGenerationTimeout(
  seconds: string,
  fn: () => Promise<void>,
): Promise<void> {
  const previous = process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT;
  process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT = seconds;
  try {
    await fn();
  } finally {
    if (previous === undefined) delete process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT;
    else process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT = previous;
  }
}

describe("prerender static shell validation", () => {
  it("stops validating when its request is done, also in work that outlives the render", async () => {
    const { owner, render } = startRender();
    // An `after()` callback runs with the async context it was registered in.
    let resumeLater!: () => void;
    const later = new Promise<void>((resolve) => {
      resumeLater = resolve;
    });
    const outlived = runInPrerenderStaticShellRender(render, async () => {
      await later;
      return {
        validating: isInPrerenderStaticShellRender(),
        hole: suspendForPrerenderStaticShell("connection()"),
        task: await trackPrerenderStaticShellTask(async () => "ran"),
      };
    });

    disposePrerenderStaticShellOwner(owner);
    resumeLater();

    await expect(outlived).resolves.toEqual({ validating: false, hole: null, task: "ran" });
    expect(render.hasHole).toBe(false);
    expect(render.abortTimer).toBeNull();
    expect(await aborted(render, 120)).toBe(false);
  });

  // Like Next.js's `makeDynamicHangingPromise` on its prerender's signal
  // (server/dynamic-rendering-utils.ts).
  it("keeps a hole pending through the render's abort, and rejects it once the request is done", async () => {
    const { owner, render } = startRender();
    const settled: string[] = [];
    const hole = runInPrerenderStaticShellRender(render, () =>
      suspendForPrerenderStaticShell<void>("connection()"),
    );
    if (!hole) throw new Error("expected a hole");
    // Kept past the render, such as in module scope for a later request.
    const kept = hole.then(
      () => settled.push("resolved"),
      (error: unknown) => {
        settled.push("rejected");
        throw error;
      },
    );

    expect(await aborted(render, 2_000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settled).toEqual([]);

    disposePrerenderStaticShellOwner(owner);
    await expect(kept).rejects.toThrow(
      "Route /page used connection() during prerendering but the render was aborted.",
    );
    expect(settled).toEqual(["rejected"]);
  });

  // Like Next.js, which tracks a hanging promise's use (`trackPromiseUsed` in
  // server/dynamic-rendering-utils.ts): a request data access nobody reads
  // holds no part of the shell up.
  it("opens a hole only once the application reads it", async () => {
    const { owner, render } = startRender();
    const hole = runInPrerenderStaticShellRender(render, () =>
      suspendForPrerenderStaticShell<void>("headers()"),
    );
    if (!hole) throw new Error("expected a hole");

    // Well past the quiet window.
    expect(await aborted(render, 120)).toBe(false);
    expect(render.hasHole).toBe(false);

    // `await` reaches the hole's own `then`.
    void (async () => {
      await hole;
    })().catch(() => {});
    expect(await aborted(render, 2_000)).toBe(true);
    expect(render.hasHole).toBe(true);
    disposePrerenderStaticShellOwner(owner);
  });

  it("opens a hole an API's own code returns only once its caller reads the API's promise", async () => {
    const { owner, render } = startRender();
    // An explicit `no-store` fetch: the fetch's own async code returns the
    // hole from inside a tracked task, which the hole releases.
    const fetched = runInPrerenderStaticShellRender(render, () =>
      trackPrerenderStaticShellCallerRead(() =>
        trackPrerenderStaticShellTask(async () => {
          await Promise.resolve();
          return suspendForPrerenderStaticShellOnCallerRead<string>("fetch()") ?? "issued";
        }),
      ),
    );

    expect(await aborted(render, 120)).toBe(false);
    expect(render.hasHole).toBe(false);
    expect(render.pendingTasks).toBe(0);

    void fetched.catch(() => {});
    expect(await aborted(render, 2_000)).toBe(true);
    expect(render.hasHole).toBe(true);
    disposePrerenderStaticShellOwner(owner);
  });

  it("opens a hole an API's own code returns after its caller already read the API's promise", async () => {
    const { owner, render } = startRender();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetched = runInPrerenderStaticShellRender(render, () =>
      trackPrerenderStaticShellCallerRead(async () => {
        await gate;
        return suspendForPrerenderStaticShellOnCallerRead<string>("fetch()") ?? "issued";
      }),
    );
    void fetched.catch(() => {});
    release();
    expect(await aborted(render, 2_000)).toBe(true);
    expect(render.hasHole).toBe(true);
    disposePrerenderStaticShellOwner(owner);
  });

  it("aborts a render still waiting on a hole before the hole rejects", async () => {
    const { owner, render } = startRender();
    const order: string[] = [];
    render.abortController.signal.addEventListener("abort", () => order.push("abort"));
    const hole = runInPrerenderStaticShellRender(render, () =>
      suspendForPrerenderStaticShell<void>("cookies()"),
    );
    if (!hole) throw new Error("expected a hole");
    const rejected = hole.catch(() => order.push("reject"));

    // The request ends before the quiet window does.
    disposePrerenderStaticShellOwner(owner);
    // React reports the tasks it aborted in a later macrotask (React 19.3's
    // Fizz `finishAbort`); a hole rejecting before then would be reported as
    // its own error.
    await Promise.resolve();
    expect(order).toEqual(["abort"]);
    await rejected;
    expect(order).toEqual(["abort", "reject"]);
    expect(render.abortController.signal.reason).toMatchObject({
      digest: "VINEXT_PRERENDER_STATIC_SHELL_HOLE",
    });
  });

  it("validates a boundary document after the page, but not once the request is done", () => {
    const { owner, render } = startRender();
    const fallback = runWithPrerenderStaticShellOwner(owner, continuePrerenderStaticShellRender);
    expect(fallback).not.toBeNull();
    expect(fallback).not.toBe(render);
    expect(owner.render).toBe(fallback);
    // The page's render ended with it.
    expect(render.ended).toBe(true);

    disposePrerenderStaticShellOwner(owner);
    // An abandoned render that reaches a boundary after the request is done.
    expect(runWithPrerenderStaticShellOwner(owner, continuePrerenderStaticShellRender)).toBeNull();
    expect(owner.render).toBe(fallback);
  });

  // Like Next.js's `prerender-client` work unit, the HTML render validates too.
  it("aborts the HTML render with the Flight render, before its holes reject", async () => {
    const { owner, render } = startRender();
    const order: string[] = [];
    const ownSignal = new AbortController().signal;
    const html = beginHtml(owner).render(ownSignal, (signal) => {
      signal?.addEventListener("abort", () => order.push("html aborted"));
      const hole = suspendForPrerenderStaticShell<void>("`searchParams`");
      // A client page catching it, as `use(searchParams.catch(...))` does.
      void hole?.catch(() => order.push("caught"));
      return { validating: isInPrerenderStaticShellRender(), hasHole: hole !== null };
    });
    expect(html).toEqual({ validating: true, hasHole: true });

    expect(await aborted(render, 2_000)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["html aborted"]);

    disposePrerenderStaticShellOwner(owner);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["html aborted", "caught"]);
  });

  // Like Next.js's final client prerender, which runs after the server
  // prerender with its own `finalClientReactController` (app-render.tsx).
  it("validates an HTML render that starts after the Flight render was aborted, on its own", async () => {
    const { owner, render } = startRender();
    // A hole inside <Suspense> lets the Flight render go quiet and abort while
    // SSR is still starting up (loading the route's client references).
    void runInPrerenderStaticShellRender(render, () =>
      suspendForPrerenderStaticShell<void>("connection()"),
    )?.catch(() => {});
    expect(await aborted(render, 2_000)).toBe(true);

    const order: string[] = [];
    let htmlSignal: AbortSignal | undefined;
    const ownSignal = new AbortController().signal;
    const html = beginHtml(owner).render(ownSignal, (signal) => {
      htmlSignal = signal;
      signal?.addEventListener("abort", () => order.push("html aborted"));
      // A client page reading `searchParams` outside <Suspense>.
      const hole = suspendForPrerenderStaticShell<void>("`searchParams`");
      void hole?.catch(() => order.push("caught"));
      return { validating: isInPrerenderStaticShellRender(), hasHole: hole !== null };
    });
    expect(html).toEqual({ validating: true, hasHole: true });
    expect(htmlSignal?.aborted).toBe(false);

    // The HTML render goes quiet and aborts with the hole's digest, so its
    // shell fails as a missing static shell.
    const htmlRender = render.htmlRenders[0];
    if (!htmlRender) throw new Error("expected the HTML render's own validation");
    expect(await aborted(htmlRender, 2_000)).toBe(true);
    expect(htmlSignal?.aborted).toBe(true);
    expect(htmlSignal?.reason).toMatchObject({ digest: "VINEXT_PRERENDER_STATIC_SHELL_HOLE" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["html aborted"]);

    disposePrerenderStaticShellOwner(owner);
    expect(htmlRender.ended).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(order).toEqual(["html aborted", "caught"]);
  });

  it("renders the HTML as before once the request is done", () => {
    const { owner } = startRender();
    const html = beginHtml(owner);
    disposePrerenderStaticShellOwner(owner);
    expect(runWithPrerenderStaticShellOwner(owner, beginPrerenderStaticShellHtml)).toBeNull();
    const ownSignal = new AbortController().signal;
    const result = html.render(ownSignal, (signal) => ({
      signal,
      validating: isInPrerenderStaticShellRender(),
    }));
    expect(result).toEqual({ signal: ownSignal, validating: false });
  });

  // A Client Component module's top-level code runs while SSR loads the
  // route's client references, before the HTML render starts.
  it("loads client modules outside the validation", async () => {
    const { owner, render } = startRender();
    const html = beginHtml(owner);
    // Even from inside the Flight render's async context.
    const loaded = runInPrerenderStaticShellRender(render, () =>
      html.load(async () => ({
        validating: isInPrerenderStaticShellRender(),
        hole: suspendForPrerenderStaticShell<Response>("fetch()"),
      })),
    );
    expect(await loaded).toEqual({ validating: false, hole: null });
    expect(render.hasHole).toBe(false);
    disposePrerenderStaticShellOwner(owner);
  });

  // Like Next.js's prerender, which tracks each module load `__next_require__`
  // starts in it (`trackPendingImport`).
  it("waits for a client module load the HTML render asks for", async () => {
    const { owner, render } = startRender();
    const html = beginHtml(owner);
    let finishLoad!: () => void;
    // SSR started the load before the render, outside the validation.
    const loading = html.load(
      () =>
        new Promise<void>((resolve) => {
          finishLoad = resolve;
        }),
    );
    html.render(undefined, () => {
      // The render reaches the module, and a hole inside <Suspense>.
      trackPrerenderStaticShellModuleLoad(loading);
      void suspendForPrerenderStaticShell<void>("connection()")?.catch(() => {});
    });
    // Well past the quiet window: the load holds the abort off.
    expect(await aborted(render, 200)).toBe(false);
    finishLoad();
    await loading;
    expect(await aborted(render, 2_000)).toBe(true);
    disposePrerenderStaticShellOwner(owner);
  });

  it("waits for a client module load in an HTML render that validates on its own", async () => {
    const { owner, render } = startRender();
    const html = beginHtml(owner);
    void runInPrerenderStaticShellRender(render, () =>
      suspendForPrerenderStaticShell<void>("connection()"),
    )?.catch(() => {});
    expect(await aborted(render, 2_000)).toBe(true);

    let finishLoad!: () => void;
    const loading = new Promise<void>((resolve) => {
      finishLoad = resolve;
    });
    let htmlSignal: AbortSignal | undefined;
    html.render(undefined, (signal) => {
      htmlSignal = signal;
      trackPrerenderStaticShellModuleLoad(loading);
      void suspendForPrerenderStaticShell<void>("`searchParams`")?.catch(() => {});
    });
    const htmlRender = render.htmlRenders[0];
    if (!htmlRender) throw new Error("expected the HTML render's own validation");
    expect(await aborted(htmlRender, 200)).toBe(false);
    finishLoad();
    await loading;
    expect(await aborted(htmlRender, 2_000)).toBe(true);
    expect(htmlSignal?.aborted).toBe(true);
    disposePrerenderStaticShellOwner(owner);
  });

  it("doesn't wait for a client module load the render doesn't ask for", async () => {
    const { owner, render } = startRender();
    const html = beginHtml(owner);
    // A module of the route whose top-level `await` never settles, which SSR
    // starts loading but the render doesn't reach.
    const loading = html.load(() => new Promise<void>(() => {}));
    trackPrerenderStaticShellModuleLoad(loading);
    html.load(() => trackPrerenderStaticShellModuleLoad(loading));
    html.render(undefined, () => {
      void suspendForPrerenderStaticShell<void>("connection()")?.catch(() => {});
    });
    expect(await aborted(render, 2_000)).toBe(true);
    disposePrerenderStaticShellOwner(owner);
  });

  it("doesn't wait for a cache call whose argument waits on a hole", async () => {
    const { owner, render } = startRender();
    // `const live = connection(); await cached(live)`: the hole opens first,
    // then the call starts and its argument never encodes.
    const call = runInPrerenderStaticShellRender(render, () => {
      const live = suspendForPrerenderStaticShell<void>("connection()");
      return trackPrerenderStaticShellTask(
        async (inputReady) => {
          await live;
          inputReady();
          return "filled";
        },
        { waitsForInput: true },
      );
    });
    void call.catch(() => {});

    expect(await aborted(render, 2_000)).toBe(true);
    expect(render.pendingTasks).toBe(0);
    disposePrerenderStaticShellOwner(owner);
  });

  it("waits for a cache call once its arguments are encoded", async () => {
    const { owner, render } = startRender();
    let finishFill!: () => void;
    const fill = new Promise<void>((resolve) => {
      finishFill = resolve;
    });
    const call = runInPrerenderStaticShellRender(render, () => {
      void suspendForPrerenderStaticShell("connection()")?.catch(() => {});
      return trackPrerenderStaticShellTask(
        async (inputReady) => {
          inputReady();
          await fill;
          return "filled";
        },
        { waitsForInput: true },
      );
    });

    // Well past the quiet window: the fill holds the abort off.
    expect(await aborted(render, 200)).toBe(false);
    expect(render.pendingTasks).toBe(1);
    finishFill();
    await expect(call).resolves.toBe("filled");
    expect(await aborted(render, 2_000)).toBe(true);
    disposePrerenderStaticShellOwner(owner);
  });

  // Like Next.js's `getCacheSignal()`, which returns null in an
  // `unstable-cache` work unit: the enclosing call holds the render, so a
  // detached nested call that never settles doesn't keep it from aborting.
  it("doesn't wait for an unstable_cache call nested in another one's callback", async () => {
    const { unstable_cache } = await import("../packages/vinext/src/shims/cache.js");
    const never = unstable_cache(
      () => new Promise<string>(() => {}),
      ["static-shell-nested-never"],
    );
    const outer = unstable_cache(async () => {
      void never();
      return "outer";
    }, ["static-shell-nested-outer"]);

    const { owner, render } = startRender();
    const value = runInPrerenderStaticShellRender(render, () => {
      // A hole inside <Suspense>.
      void suspendForPrerenderStaticShell<void>("connection()")?.catch(() => {});
      return outer();
    });
    await expect(value).resolves.toBe("outer");
    expect(await aborted(render, 2_000)).toBe(true);
    expect(render.pendingTasks).toBe(0);
    disposePrerenderStaticShellOwner(owner);
  });

  // Like Next.js, which bounds each page's prerender by
  // `staticPageGenerationTimeout` (export/worker.ts): a tracked call that
  // never settles fails the route instead of keeping the render from aborting.
  it("fails the route once tracked work outlives staticPageGenerationTimeout", async () => {
    const previous = process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT;
    process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT = "0.2";
    try {
      const failures: Error[] = [];
      const owner: PrerenderStaticShellOwner = {
        render: null,
        fail: (error) => failures.push(error),
      };
      const render = runWithPrerenderStaticShellOwner(owner, () =>
        beginPrerenderStaticShellRender("/page"),
      );
      if (!render) throw new Error("expected a static shell render");
      runInPrerenderStaticShellRender(render, () => {
        // An unawaited call that never settles, then a hole outside Suspense.
        void trackPrerenderStaticShellTask(() => new Promise<void>(() => {}));
        void suspendForPrerenderStaticShell<void>("connection()")?.catch(() => {});
      });
      expect(await aborted(render, 120)).toBe(false);
      expect(await aborted(render, 2_000)).toBe(true);
      expect(failures.map((error) => error.message)).toEqual([
        expect.stringContaining("Failed to build /page because it took more than 0.2 seconds"),
      ]);
      disposePrerenderStaticShellOwner(owner);
    } finally {
      if (previous === undefined) delete process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT;
      else process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT = previous;
    }
  });

  // Next.js races the whole page export against one timer (export/worker.ts):
  // output that never stops doesn't keep restarting the deadline.
  it("fails the route at an absolute deadline while a render beside a hole keeps streaming", async () => {
    await withStaticPageGenerationTimeout("0.2", async () => {
      const failures: Error[] = [];
      const owner: PrerenderStaticShellOwner = {
        render: null,
        fail: (error) => failures.push(error),
      };
      const render = runWithPrerenderStaticShellOwner(owner, () =>
        beginPrerenderStaticShellRender("/page"),
      );
      if (!render) throw new Error("expected a static shell render");
      runInPrerenderStaticShellRender(render, () => {
        void suspendForPrerenderStaticShell<void>("connection()")?.catch(() => {});
      });
      // Flight output more often than the quiet window, with no task pending.
      const stream = setInterval(() => notePrerenderStaticShellActivity(render), 10);
      try {
        expect(await aborted(render, 120)).toBe(false);
        expect(render.pendingTasks).toBe(0);
        expect(await aborted(render, 1_000)).toBe(true);
        expect(failures.map((error) => error.message)).toEqual([
          expect.stringContaining("Failed to build /page because it took more than 0.2 seconds"),
        ]);
      } finally {
        clearInterval(stream);
        disposePrerenderStaticShellOwner(owner);
      }
    });
  });

  it("bounds the HTML render's own validation by the deadline the page's render started", async () => {
    await withStaticPageGenerationTimeout("0.3", async () => {
      const failures: Error[] = [];
      const owner: PrerenderStaticShellOwner = {
        render: null,
        fail: (error) => failures.push(error),
      };
      const flight = runWithPrerenderStaticShellOwner(owner, () =>
        beginPrerenderStaticShellRender("/page"),
      );
      if (!flight) throw new Error("expected a static shell render");
      runInPrerenderStaticShellRender(flight, () => {
        // A hole inside <Suspense>: the Flight render aborts once quiet.
        void suspendForPrerenderStaticShell<void>("connection()")?.catch(() => {});
      });
      expect(await aborted(flight, 2_000)).toBe(true);
      expect(failures).toEqual([]);
      // The HTML render then validates on its own, and waits on a client
      // module load that never settles.
      const html = beginHtml(owner);
      html.render(undefined, () =>
        trackPrerenderStaticShellModuleLoad(new Promise<never>(() => {})),
      );
      const htmlRender = flight.htmlRenders[0];
      if (!htmlRender) throw new Error("expected the HTML render's own validation");
      expect(await aborted(htmlRender, 1_000)).toBe(true);
      expect(failures.map((error) => error.message)).toEqual([
        expect.stringContaining("Failed to build /page because it took more than 0.3 seconds"),
      ]);
      disposePrerenderStaticShellOwner(owner);
    });
  });

  // Next.js's one timer bounds the whole page export (export/worker.ts): a
  // validation that starts after it passed, here the HTML render's own once
  // the Flight render was aborted, doesn't wait again.
  it("fails an HTML render's own validation that starts after the deadline passed", async () => {
    await withStaticPageGenerationTimeout("0.1", async () => {
      const failures: Error[] = [];
      const owner: PrerenderStaticShellOwner = {
        render: null,
        fail: (error) => failures.push(error),
      };
      const flight = runWithPrerenderStaticShellOwner(owner, () =>
        beginPrerenderStaticShellRender("/page"),
      );
      if (!flight) throw new Error("expected a static shell render");
      runInPrerenderStaticShellRender(flight, () => {
        // A hole inside <Suspense>: the Flight render aborts once quiet.
        void suspendForPrerenderStaticShell<void>("connection()")?.catch(() => {});
      });
      expect(await aborted(flight, 2_000)).toBe(true);
      // The deadline passes before SSR starts the HTML render.
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(failures).toEqual([]);
      const html = beginHtml(owner);
      html.render(undefined, () =>
        trackPrerenderStaticShellModuleLoad(new Promise<never>(() => {})),
      );
      const htmlRender = flight.htmlRenders[0];
      if (!htmlRender) throw new Error("expected the HTML render's own validation");
      expect(await aborted(htmlRender, 500)).toBe(true);
      expect(failures.map((error) => error.message)).toEqual([
        expect.stringContaining("Failed to build /page because it took more than 0.1 seconds"),
      ]);
      disposePrerenderStaticShellOwner(owner);
    });
  });

  // The metadata read's bailout belongs to the request: a boundary document
  // (`not-found.tsx`) that replaces the page's render while generateMetadata()
  // is still pending ends the prerender as dynamic, as the page's render would.
  it("runs a metadata read's held bailout at the deadline after a boundary document replaces the page's render", async () => {
    await withStaticPageGenerationTimeout("0.2", async () => {
      const failures: Error[] = [];
      const owner: PrerenderStaticShellOwner = {
        render: null,
        fail: (error) => failures.push(error),
      };
      const page = runWithPrerenderStaticShellOwner(owner, () =>
        beginPrerenderStaticShellRender("/page"),
      );
      if (!page) throw new Error("expected a static shell render");
      let bailouts = 0;
      runInPrerenderStaticShellRender(page, () => {
        void runOutsidePrerenderStaticShellRender(async () => {
          deferPrerenderStaticShellRequestApiBailout(() => bailouts++);
          await new Promise<never>(() => {});
        });
      });
      const boundary = runWithPrerenderStaticShellOwner(owner, continuePrerenderStaticShellRender);
      if (!boundary) throw new Error("expected the boundary document's validation");
      runInPrerenderStaticShellRender(boundary, () => {
        // The boundary waits on tracked work that never settles.
        void trackPrerenderStaticShellTask(() => new Promise<void>(() => {}));
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(bailouts).toBe(1);
      expect(failures).toEqual([]);
      disposePrerenderStaticShellOwner(owner);
    });
  });

  it("runs a metadata read's held bailout once a boundary document that replaced the page's render goes quiet", async () => {
    const { owner, render: page } = startRender();
    let bailouts = 0;
    runInPrerenderStaticShellRender(page, () => {
      void runOutsidePrerenderStaticShellRender(async () => {
        deferPrerenderStaticShellRequestApiBailout(() => bailouts++);
        await new Promise<never>(() => {});
      });
    });
    const boundary = runWithPrerenderStaticShellOwner(owner, continuePrerenderStaticShellRender);
    if (!boundary) throw new Error("expected the boundary document's validation");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(bailouts).toBe(1);
    expect(boundary.abortController.signal.aborted).toBe(false);
    disposePrerenderStaticShellOwner(owner);
  });

  // `staticPageGenerationTimeout: Infinity` leaves no deadline to wake a held
  // bailout while a generateViewport() call never settles: the read ends the
  // prerender as dynamic at once, as it does outside the validation.
  it("hands a metadata read's bailout back when no deadline can run", async () => {
    await withStaticPageGenerationTimeout("Infinity", async () => {
      const { owner, render } = startRender();
      const bailout = () => {};
      let returned: unknown;
      runInPrerenderStaticShellRender(render, () => {
        void runOutsidePrerenderStaticShellRender(async () => {
          returned = deferPrerenderStaticShellRequestApiBailout(bailout);
          await new Promise<never>(() => {});
        });
        void runOutsidePrerenderStaticShellRender(() => new Promise<never>(() => {}));
      });
      expect(returned).toBe(bailout);
      expect(owner.requestDataBailout ?? null).toBeNull();
      expect(owner.requestDataWaits?.size ?? 0).toBe(0);
      disposePrerenderStaticShellOwner(owner);
    });
  });

  // vinext's prerender ends as dynamic at a `headers()` read outside the
  // validation. In generateMetadata(), the validation holds that bailout, but
  // never waits on it for good.
  it("runs a metadata read's held bailout once that call holds up a quiet render", async () => {
    const { owner, render } = startRender();
    let bailouts = 0;
    runInPrerenderStaticShellRender(render, () => {
      void runOutsidePrerenderStaticShellRender(async () => {
        expect(deferPrerenderStaticShellRequestApiBailout(() => bailouts++)).toBeNull();
        await new Promise<never>(() => {});
      });
    });
    expect(render.pendingTasks).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(bailouts).toBe(1);
    expect(render.abortController.signal.aborted).toBe(false);
    disposePrerenderStaticShellOwner(owner);
  });

  it("runs a settled metadata read's held bailout once tracked work outlives staticPageGenerationTimeout", async () => {
    const previous = process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT;
    process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT = "0.2";
    try {
      const failures: Error[] = [];
      const owner: PrerenderStaticShellOwner = {
        render: null,
        fail: (error) => failures.push(error),
      };
      const render = runWithPrerenderStaticShellOwner(owner, () =>
        beginPrerenderStaticShellRender("/page"),
      );
      if (!render) throw new Error("expected a static shell render");
      let bailouts = 0;
      await runInPrerenderStaticShellRender(render, async () => {
        await runOutsidePrerenderStaticShellRender(async () => {
          deferPrerenderStaticShellRequestApiBailout(() => bailouts++);
        });
        // The body opens no hole, but waits on a call that never settles.
        void trackPrerenderStaticShellTask(() => new Promise<void>(() => {}));
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(bailouts).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(bailouts).toBe(1);
      expect(failures).toEqual([]);
      disposePrerenderStaticShellOwner(owner);
    } finally {
      if (previous === undefined) delete process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT;
      else process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT = previous;
    }
  });

  it("runs a settled metadata read's held bailout once an untracked body wait outlives staticPageGenerationTimeout", async () => {
    const previous = process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT;
    process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT = "0.05";
    try {
      const failures: Error[] = [];
      const owner: PrerenderStaticShellOwner = {
        render: null,
        fail: (error) => failures.push(error),
      };
      const render = runWithPrerenderStaticShellOwner(owner, () =>
        beginPrerenderStaticShellRender("/page"),
      );
      if (!render) throw new Error("expected a static shell render");
      let bailouts = 0;
      void runInPrerenderStaticShellRender(render, async () => {
        await runOutsidePrerenderStaticShellRender(async () => {
          deferPrerenderStaticShellRequestApiBailout(() => bailouts++);
        });
        // The body opens no hole, and waits on a promise the validation
        // doesn't track, such as a database call that never settles.
        await new Promise<never>(() => {});
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(render.pendingTasks).toBe(0);
      expect(render.hasHole).toBe(false);
      expect(bailouts).toBe(0);
      await new Promise((resolve) => setTimeout(resolve, 160));
      expect(bailouts).toBe(1);
      expect(failures).toEqual([]);
      disposePrerenderStaticShellOwner(owner);
    } finally {
      if (previous === undefined) delete process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT;
      else process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT = previous;
    }
  });

  it("runs a metadata read's held bailout beside a viewport call that never settles", async () => {
    const previous = process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT;
    process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT = "0.2";
    try {
      const failures: Error[] = [];
      const owner: PrerenderStaticShellOwner = {
        render: null,
        fail: (error) => failures.push(error),
      };
      const render = runWithPrerenderStaticShellOwner(owner, () =>
        beginPrerenderStaticShellRender("/page"),
      );
      if (!render) throw new Error("expected a static shell render");
      let bailouts = 0;
      runInPrerenderStaticShellRender(render, () => {
        // As the head starts them together: generateMetadata() reads request
        // data and hangs, generateViewport() hangs without reading any.
        void runOutsidePrerenderStaticShellRender(async () => {
          deferPrerenderStaticShellRequestApiBailout(() => bailouts++);
          await new Promise<never>(() => {});
        });
        void runOutsidePrerenderStaticShellRender(() => new Promise<never>(() => {}));
      });
      expect(render.pendingTasks).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(bailouts).toBe(1);
      expect(failures).toEqual([]);
      disposePrerenderStaticShellOwner(owner);
    } finally {
      if (previous === undefined) delete process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT;
      else process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT = previous;
    }
  });

  // Next.js runs an unstable_cache callback in an `unstable-cache` work unit,
  // where `getCacheSignal()` is null and none of the `prerender` cases of
  // use-cache-wrapper.ts apply: a `"use cache"` call made there neither holds
  // the prerender open nor leaves a short-lived entry out of the shell.
  it("doesn't hold the prerender for a use cache call nested in an unstable_cache callback", async () => {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const { setCacheHandler, MemoryCacheHandler, unstable_cache, cacheLife } =
      await import("../packages/vinext/src/shims/cache.js");
    const { workUnitAsyncStorage } =
      await import("../packages/vinext/src/shims/internal/work-unit-async-storage.js");
    setCacheHandler(new MemoryCacheHandler());

    const never = registerCachedFunction(
      () => new Promise<string>(() => {}),
      "test:static-shell-unstable-cache-nested-never",
    );
    const shortLived = registerCachedFunction(async () => {
      cacheLife("seconds");
      return "short-lived";
    }, "test:static-shell-unstable-cache-nested-short-lived");
    const outer = unstable_cache(async () => {
      void never();
      return shortLived();
    }, ["static-shell-unstable-cache-nested-use-cache"]);

    const reads: Promise<void>[] = [];
    const { owner, render } = startRender();
    const controller = new AbortController();
    const value = workUnitAsyncStorage.run(
      {
        type: "prerender",
        renderSignal: controller.signal,
        route: "/page",
        trackPrerenderCacheRead: (settled) => reads.push(settled),
      },
      () =>
        runInPrerenderStaticShellRender(render, () => {
          // A hole inside <Suspense>.
          void suspendForPrerenderStaticShell<void>("connection()")?.catch(() => {});
          return outer();
        }),
    );
    await expect(value).resolves.toBe("short-lived");
    expect(await aborted(render, 2_000)).toBe(true);
    expect(render.pendingTasks).toBe(0);
    expect(reads).toEqual([]);
    controller.abort();
    disposePrerenderStaticShellOwner(owner);
  });

  // Next.js's prerender leaves a short-lived entry out of the static shell
  // whichever caller reads it (use-cache-wrapper.ts): one that joins a fill
  // whose function rejects can't complete the shell by catching the error
  // either.
  it("suspends a caller that joins a short-lived fill that rejects, like the fill's leader", async () => {
    const { registerCachedFunction } =
      await import("../packages/vinext/src/shims/cache-runtime.js");
    const { setCacheHandler, MemoryCacheHandler, cacheLife } =
      await import("../packages/vinext/src/shims/cache.js");
    const { workUnitAsyncStorage } =
      await import("../packages/vinext/src/shims/internal/work-unit-async-storage.js");
    setCacheHandler(new MemoryCacheHandler());

    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const failing = registerCachedFunction(async () => {
      calls++;
      cacheLife("seconds");
      await gate;
      throw new Error("failed to load");
    }, "test:static-shell-shared-short-lived-rejection");

    const renders = [startRender(), startRender()];
    const outcomes: string[] = [];
    // Two prerenders, as two routes of one build: the first leads the fill,
    // the second joins it, and each page catches the error.
    for (const [index, { render }] of renders.entries()) {
      const controller = new AbortController();
      void workUnitAsyncStorage.run(
        { type: "prerender", renderSignal: controller.signal, route: "/page" },
        () =>
          runInPrerenderStaticShellRender(render, async () => {
            try {
              await failing();
              outcomes[index] = "value";
            } catch {
              outcomes[index] = "caught";
            }
          }),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    release();

    for (const { render } of renders) {
      expect(await aborted(render, 2_000)).toBe(true);
      expect(render.hasHole).toBe(true);
    }
    expect(outcomes).toEqual([]);
    expect(calls).toBe(1);
    for (const { owner } of renders) disposePrerenderStaticShellOwner(owner);
  });
});
