import { describe, expect, it, vi } from "vite-plus/test";
import { loadCacheFlightCodec } from "./helpers/cache-flight-codec.js";
import {
  createRuntimePrerenderStages,
  getRuntimePrerenderMode,
} from "../packages/vinext/src/server/app-runtime-prerender-stages.js";
import {
  RenderStage,
  type StagedRenderingController,
} from "../packages/vinext/src/shims/internal/staged-rendering.js";
import { workUnitAsyncStorage } from "../packages/vinext/src/shims/internal/work-unit-async-storage.js";
import { runInWorkStoreScope } from "../packages/vinext/src/shims/internal/work-store-scope.js";
import { isPrerenderInterruptedError } from "../packages/vinext/src/shims/internal/sync-io.js";

// Next.js 16.4.6 finalRuntimeServerPrerender (app-render.tsx:1913-2043): the
// render advances a stage per task, and the bytes each stage wrote give `w`
// (session data unblocked shell content) and `a` (where the shell ends).

const encoder = new TextEncoder();

/** A Flight stand-in that writes a part once each stage is released. */
function stagedFlight(parts: Array<[RenderStage | null, string]>) {
  let seenController: StagedRenderingController | null | undefined;
  let seenStoreType: string | undefined;
  const renderFlight = () => {
    const store = workUnitAsyncStorage.getStore();
    seenStoreType = store?.type;
    seenController = store && "stagedRendering" in store ? store.stagedRendering : undefined;
    const controller = seenController!;
    return new ReadableStream<Uint8Array>({
      async start(stream) {
        for (const [stage, text] of parts) {
          if (stage !== null) await controller.waitForStage(stage as never);
          stream.enqueue(encoder.encode(text));
        }
        stream.close();
      },
    });
  };
  return {
    renderFlight,
    seen: () => ({ controller: seenController, storeType: seenStoreType }),
  };
}

async function readText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return new Response(stream).text();
}

describe("createRuntimePrerenderStages", () => {
  it("maps a prefetch stage to Next.js's runtime prerender mode", () => {
    expect(getRuntimePrerenderMode("shell")).toBe("session-shell-only");
    expect(getRuntimePrerenderMode("prefetch")).toBe("rewindable-session-shell");
    expect(getRuntimePrerenderMode("navigation")).toBe("navigation");
  });

  it("reports session data in the shell and where the shell ends", async () => {
    const stages = createRuntimePrerenderStages("rewindable-session-shell", null);
    const flight = stagedFlight([
      [null, "static;"],
      [RenderStage.ShellRuntime, "cookies;"],
      [RenderStage.PrefetchRuntime, "params;"],
    ]);
    const text = await readText(stages.render(flight.renderFlight));

    expect(text).toBe("static;cookies;params;");
    expect(flight.seen()).toEqual({
      controller: stages.controller,
      storeType: "prerender-runtime",
    });
    expect(await stages.shellUsedSessionData).toBe(true);
    expect(await stages.shellByteLength).toBe("static;cookies;".length);
  });

  it("sends a null shell length when the link's data added nothing", async () => {
    const stages = createRuntimePrerenderStages("rewindable-session-shell", null);
    const flight = stagedFlight([[null, "static;"]]);
    await readText(stages.render(flight.renderFlight));

    expect(await stages.shellUsedSessionData).toBe(false);
    expect(await stages.shellByteLength).toBeNull();
  });

  it("ends an App Shell at ShellRuntime, with no shell length", async () => {
    const stages = createRuntimePrerenderStages("session-shell-only", null);
    expect(stages.finalStage).toBe(RenderStage.ShellRuntime);
    expect(stages.shellByteLength).toBeUndefined();
    const flight = stagedFlight([
      [null, "static;"],
      [RenderStage.ShellRuntime, "cookies;"],
    ]);
    await readText(stages.render(flight.renderFlight));
    expect(await stages.shellUsedSessionData).toBe(true);
    expect(stages.controller.currentStage).toBe(RenderStage.ShellRuntime);
  });

  it("counts a slow cache fill in the stage that started it", async () => {
    // Next.js's runtime prerender reads its caches from the resume data cache
    // its prospective render filled, so a fill resolves within its stage's
    // task. vinext's fills can take macrotasks: the next stage waits for them.
    let pending = 0;
    const waiters: Array<() => void> = [];
    const cacheTasks = {
      hasPending: () => pending > 0,
      waitForSettled: () =>
        pending === 0 ? Promise.resolve() : new Promise<void>((r) => waiters.push(r)),
    };
    const stages = createRuntimePrerenderStages("rewindable-session-shell", null, cacheTasks);
    const renderFlight = () =>
      new ReadableStream<Uint8Array>({
        async start(stream) {
          stream.enqueue(encoder.encode("static;"));
          // A "use cache" fill in the static stage that outlasts a few tasks.
          pending++;
          await new Promise((resolve) => setTimeout(resolve, 20));
          stream.enqueue(encoder.encode("cached;"));
          pending--;
          for (const resolve of waiters.splice(0)) resolve();
          await stages.controller.waitForStage(RenderStage.ShellRuntime);
          stream.enqueue(encoder.encode("cookies;"));
          stream.close();
        },
      });
    const text = await readText(stages.render(renderFlight));

    expect(text).toBe("static;cached;cookies;");
    // Had the fill been counted in a later stage, `cached;` would make the
    // session stage look larger, and the shell would end elsewhere.
    expect(await stages.shellUsedSessionData).toBe(true);
    expect(await stages.shellByteLength).toBeNull();
    expect(stages.controller.currentStage).toBe(RenderStage.PrefetchRuntime);
  });

  it("leaves out what the render writes after its abort", async () => {
    const abort = new AbortController();
    const stages = createRuntimePrerenderStages("rewindable-session-shell", abort.signal);
    const flight = stagedFlight([
      [null, "static;"],
      [RenderStage.ShellRuntime, "cookies;"],
    ]);
    const stream = stages.render(() => {
      const source = flight.renderFlight();
      // The shell aborts once the session stage wrote; a hole's error row
      // would follow.
      void stages.controller.waitForStage(RenderStage.ShellRuntime).then(() => {
        setTimeout(() => abort.abort(), 0);
      });
      // React writes an aborted hole's error row once the abort happened, so
      // the row waits for it (else it would land before the abort, in the
      // session stage, and rightly be kept).
      return source.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          async flush(controller) {
            if (!abort.signal.aborted) {
              await new Promise((resolve) =>
                abort.signal.addEventListener("abort", resolve, { once: true }),
              );
            }
            controller.enqueue(encoder.encode("error-row;"));
          },
        }),
      );
    });
    const text = await readText(stream);
    expect(text).not.toContain("error-row");
    expect(text.startsWith("static;")).toBe(true);
  });
});

describe("createRuntimePrerenderStages finishAccumulating", () => {
  it("finishes the accumulators in a task after the last stage, like Next.js", async () => {
    // app-render.tsx:1997-2003: staleTimeIterable.close() and
    // finishAccumulatingVaryParams run after NavigationRuntime.
    let stageAtFinish: RenderStage | null = null;
    const stages = createRuntimePrerenderStages("navigation", null, null, () => {
      stageAtFinish = stages.controller.currentStage;
    });
    const flight = stagedFlight([
      [null, "static;"],
      [RenderStage.NavigationRuntime, "navigation;"],
    ]);
    await readText(stages.render(flight.renderFlight));
    for (let tick = 0; tick < 10 && stageAtFinish === null; tick++) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(stageAtFinish).toBe(RenderStage.NavigationRuntime);
  });
});

describe("createRuntimePrerenderStages with the real Flight encoder", () => {
  it("counts each stage's rows in that stage, though Flight flushes on its own tasks", async () => {
    // Flight's edge build pings and flushes on `setTimeout(0)`, after the
    // stage's task. Next.js's Node build flushes on a fast immediate drained
    // in the task (app-render.tsx:1997-2000), so its bytes land in the stage
    // that released them; the stages wait for Flight to go quiet to match.
    const { renderToReadableStream } = loadCacheFlightCodec();
    const stages = createRuntimePrerenderStages("rewindable-session-shell", null);
    const controller = stages.controller;
    const stream = stages.render((signal) =>
      renderToReadableStream(
        {
          shell: "static content",
          // cookies() resolve at ShellRuntime, params at PrefetchRuntime.
          session: controller.waitForStage(RenderStage.ShellRuntime).then(() => "cookie-data"),
          link: controller.waitForStage(RenderStage.PrefetchRuntime).then(() => "param-data"),
        },
        { signal },
      ),
    );
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    expect(text).toContain("cookie-data");
    expect(text).toContain("param-data");

    expect(await stages.shellUsedSessionData).toBe(true);
    const shellByteLength = await stages.shellByteLength;
    expect(typeof shellByteLength).toBe("number");
    const shell = new TextDecoder().decode(bytes.subarray(0, shellByteLength as number));
    expect(shell).toContain("static content");
    expect(shell).toContain("cookie-data");
    expect(shell).not.toContain("param-data");
  });
});

describe("createRuntimePrerenderStages unexpected aborts", () => {
  it("aborts on sync IO before Dynamic and leaves w and a unresolved, like Next.js", async () => {
    // app-render.tsx:1807-1816 and 1874-1903: a runtime prerender tracks sync
    // IO in every stage before Dynamic; the render aborts, the result is
    // partial, and the deferreds never resolve.
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const reasons: unknown[] = [];
      const stages = createRuntimePrerenderStages(
        "rewindable-session-shell",
        null,
        null,
        null,
        (reason) => reasons.push(reason),
      );
      let renderSignal: AbortSignal | null = null;
      // What the render wrote is read after the abort, so it is left out,
      // as Next.js cancels its reader on the abort.
      await readText(
        runInWorkStoreScope(() =>
          stages.render((signal) => {
            renderSignal = signal;
            return new ReadableStream<Uint8Array>({
              start(stream) {
                stream.enqueue(encoder.encode("static;"));
                Math.random();
              },
            });
          }),
        ),
      );
      expect(renderSignal!.aborted).toBe(true);
      expect(isPrerenderInterruptedError(renderSignal!.reason)).toBe(true);
      expect(reasons).toHaveLength(1);
      expect(String((reasons[0] as Error).message)).toContain("Math.random()");
      expect(errorLog).toHaveBeenCalledTimes(1);

      let settled = false;
      void stages.shellUsedSessionData.then(() => (settled = true));
      void stages.shellByteLength!.then(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
    } finally {
      errorLog.mockRestore();
    }
  });

  it("errors the response when a stage fails, without reporting a measured shell", async () => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const reasons: unknown[] = [];
      const stages = createRuntimePrerenderStages(
        "rewindable-session-shell",
        null,
        null,
        null,
        (reason) => reasons.push(reason),
      );
      const failure = new Error("render failed to start");
      const stream = stages.render(() => {
        throw failure;
      });
      await expect(stream.getReader().read()).rejects.toBe(failure);
      expect(reasons).toEqual([failure]);
      // The render is aborted, so no stage is released after the failure.
      await expect(stages.controller.waitForStage(RenderStage.PrefetchRuntime)).rejects.toBe(
        failure,
      );

      let settled = false;
      void stages.shellUsedSessionData.then(() => (settled = true));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
    } finally {
      errorLog.mockRestore();
    }
  });
});
