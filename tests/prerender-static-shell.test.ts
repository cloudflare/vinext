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
  disposePrerenderStaticShellOwner,
  isInPrerenderStaticShellRender,
  runInPrerenderStaticShellRender,
  runWithPrerenderStaticShellOwner,
  suspendForPrerenderStaticShell,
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
  it("counts a hole a client module opens while loading for the HTML render that shares the Flight abort", async () => {
    const { owner, render } = startRender();
    const html = beginHtml(owner);
    // A `no-store` fetch at module scope, which the module keeps.
    let hole: Promise<Response> | null = null;
    await html.load(async () => {
      hole = suspendForPrerenderStaticShell<Response>("fetch()");
      void hole?.catch(() => {});
    });
    expect(hole).not.toBeNull();
    // Nothing aborts before the HTML render starts.
    expect(await aborted(render, 120)).toBe(false);

    let htmlSignal: AbortSignal | undefined;
    html.render(undefined, (signal) => {
      htmlSignal = signal;
    });
    // The page's own renders have no hole of their own: the module's opens it.
    expect(await aborted(render, 2_000)).toBe(true);
    expect(htmlSignal?.aborted).toBe(true);
    disposePrerenderStaticShellOwner(owner);
  });

  it("counts a hole a client module opens while loading for an HTML render that validates on its own", async () => {
    const { owner, render } = startRender();
    const html = beginHtml(owner);
    void runInPrerenderStaticShellRender(render, () =>
      suspendForPrerenderStaticShell<void>("connection()"),
    )?.catch(() => {});
    void html.load(async () => {
      void suspendForPrerenderStaticShell<Response>("fetch()")?.catch(() => {});
    });
    // The Flight render goes quiet and aborts while SSR is still loading.
    expect(await aborted(render, 2_000)).toBe(true);
    const htmlRender = render.htmlRenders[0];
    if (!htmlRender) throw new Error("expected the HTML render's own validation");
    // A render that hasn't started isn't aborted, however long loading takes.
    expect(await aborted(htmlRender, 120)).toBe(false);

    let htmlSignal: AbortSignal | undefined;
    html.render(undefined, (signal) => {
      htmlSignal = signal;
    });
    expect(await aborted(htmlRender, 2_000)).toBe(true);
    expect(htmlSignal?.aborted).toBe(true);
    expect(htmlSignal?.reason).toMatchObject({ digest: "VINEXT_PRERENDER_STATIC_SHELL_HOLE" });
    disposePrerenderStaticShellOwner(owner);
  });

  // With `vinext({ rsc: false })`, SSR awaits every client reference, also a
  // module whose top-level `await` is on a `no-store` fetch.
  it("stops waiting for a client module load that waits on a hole, and starts the render", async () => {
    const { owner, render } = startRender();
    const html = beginHtml(owner);
    let moduleLoaded = false;
    const loaded = html.load(async () => {
      await suspendForPrerenderStaticShell<Response>("fetch()");
      moduleLoaded = true;
    });
    await expect(loaded).resolves.toBeUndefined();
    expect(moduleLoaded).toBe(false);

    let htmlSignal: AbortSignal | undefined;
    html.render(undefined, (signal) => {
      htmlSignal = signal;
    });
    // The render suspends on the module like on any hole, and is aborted.
    expect(await aborted(render, 2_000)).toBe(true);
    expect(htmlSignal?.aborted).toBe(true);
    disposePrerenderStaticShellOwner(owner);
  });

  it("waits for a client module load that is still doing tracked work", async () => {
    const { owner } = startRender();
    const html = beginHtml(owner);
    let finishFetch!: () => void;
    const fetched = new Promise<void>((resolve) => {
      finishFetch = resolve;
    });
    let moduleLoaded = false;
    const loaded = html.load(async () => {
      void suspendForPrerenderStaticShell<void>("connection()")?.catch(() => {});
      await trackPrerenderStaticShellTask(() => fetched);
      moduleLoaded = true;
    });
    // Well past the quiet window: the fetch holds it off.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(moduleLoaded).toBe(false);
    finishFetch();
    await loaded;
    expect(moduleLoaded).toBe(true);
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
      void suspendForPrerenderStaticShell("connection()");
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
});
