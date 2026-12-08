/**
 * `next dev` renders a Cache Components page's document in stages and keeps
 * the Flight output each stage wrote, so its static shell validation replays
 * those bytes into the HTML renderer instead of rendering the server again:
 * a Server Component runs, and logs, once per request.
 *
 * The render runs in a request work unit holding the stage controller, as a
 * staged navigation does (server/app-page-render.ts `createStagedNavigationRender`):
 * request data resolves in its stage (cookies() and headers() at
 * ShellRuntime, searchParams at PrefetchRuntime, connection() at Dynamic), and
 * each stage waits for Flight to write what it released
 * (server/app-runtime-prerender-stages.ts `runStagesSettlingOutput`), so a
 * chunk is counted in the stage that produced it.
 *
 * Ported from Next.js 16.4.6: packages/next/src/server/app-render/app-render.tsx
 * (the dev render's stages and `accumulatedChunks`, read by
 * `validateStaticShellAtStage` :7360-7580, and
 * `createNodeStreamWithLateRelease`).
 */
import {
  collectStageChunk,
  createStageChunksAccumulator,
  RenderStage,
  StagedRenderingController,
  SyncIOMode,
  type AccumulatedStreamChunks,
  type AdvanceableRenderStage,
} from "vinext/shims/internal/staged-rendering";
import {
  createStagedPrerenderCacheTasks,
  waitForStagedPrerenderCacheTasks,
} from "vinext/shims/internal/staged-prerender-cache-tasks";
import { installSyncIOTracking } from "vinext/shims/internal/sync-io";
import {
  workUnitAsyncStorage,
  type RequestStore,
} from "vinext/shims/internal/work-unit-async-storage";
import {
  runInWorkStoreScope,
  runWithWorkStoreRoute,
} from "vinext/shims/internal/work-store-scope";
import { runStagesSettlingOutput, type StageStep } from "./app-runtime-prerender-stages.js";
import type { AppSsrRenderResult } from "./app-page-stream.js";
import type {
  DevShellValidationRender,
  DevShellValidationStage,
} from "./app-page-dev-shell-validation.js";

export type DevStagedDocumentRender = {
  /**
   * Run the Flight render in the stages. The response streams from the first
   * stage on.
   */
  render(renderFlight: () => ReadableStream<Uint8Array>): Promise<ReadableStream<Uint8Array>>;
  /**
   * Each stage's chunks once the render's stream ended, null when it failed:
   * a failed render is reported by the page's own response.
   */
  chunks: Promise<AccumulatedStreamChunks | null>;
};

/** What a dev document's render hands its shell validation. */
export type AppPageDevShellReplay = {
  /** The render's Flight chunks by stage, null when the render failed. */
  chunks: Promise<AccumulatedStreamChunks | null>;
  /** Render the document's HTML from a Flight stream, as `renderDevShellStage` needs. */
  renderHtml: (
    rscStream: ReadableStream<Uint8Array>,
    isServerPartial: boolean,
  ) => Promise<AppSsrRenderResult>;
};

/** The stages a dev document renders in, as Next.js's dev render. */
const DEV_DOCUMENT_STAGES: readonly AdvanceableRenderStage[] = [
  RenderStage.PrefetchStatic,
  RenderStage.NavigationStatic,
  RenderStage.Static,
  RenderStage.ShellRuntime,
  RenderStage.PrefetchRuntime,
  RenderStage.NavigationRuntime,
  RenderStage.Dynamic,
];

export function createDevStagedDocumentRender(
  partialPrefetching: boolean,
): DevStagedDocumentRender {
  const controller = new StagedRenderingController({
    abortSignal: null,
    abandonController: null,
    // Next.js's getSyncIOMode (app-render.tsx:5472-5479): sync IO ends a
    // static stage, so what it renders is a hole of the static shell.
    syncIO: partialPrefetching
      ? SyncIOMode.AllowedInDynamic
      : SyncIOMode.AllowedInRuntimeOrDynamic,
    finalStage: null,
  });
  const cacheTasks = createStagedPrerenderCacheTasks();
  const accumulator = createStageChunksAccumulator();
  let resolveChunks!: (chunks: AccumulatedStreamChunks | null) => void;
  const chunks = new Promise<AccumulatedStreamChunks | null>((resolve) => {
    resolveChunks = resolve;
  });
  return {
    chunks,
    render(renderFlight) {
      const store: RequestStore = {
        type: "request",
        stagedRendering: controller,
        stagedFallbackParams: null,
        cacheTasks,
      };
      installSyncIOTracking();
      let resolveResponseStream!: (stream: ReadableStream<Uint8Array>) => void;
      const responseStream = new Promise<ReadableStream<Uint8Array>>((resolve) => {
        resolveResponseStream = resolve;
      });
      let bytesWritten = 0;
      const neverAborted = new AbortController().signal;
      const advance = (stage: AdvanceableRenderStage) => () => {
        controller.advanceStage(stage);
      };
      const steps: StageStep[] = [
        {
          run: () => {
            controller.advanceStage(RenderStage.ShellStatic);
            const collected = renderFlight().pipeThrough(
              new TransformStream<Uint8Array, Uint8Array>({
                transform(chunk, streamController) {
                  bytesWritten += chunk.byteLength;
                  // The stage the render is in when Flight wrote the chunk:
                  // each stage waits for Flight to go quiet before the next.
                  collectStageChunk(accumulator, controller.currentStage, chunk);
                  streamController.enqueue(chunk);
                },
                flush() {
                  resolveChunks(accumulator);
                },
              }),
            );
            // One branch for the response, one read to the end here, so the
            // chunks are collected however slowly the response is read.
            const [forResponse, forChunks] = collected.tee();
            resolveResponseStream(forResponse);
            void (async () => {
              const reader = forChunks.getReader();
              try {
                while (!(await reader.read()).done);
              } catch {
                resolveChunks(null);
              }
            })();
          },
        },
        ...DEV_DOCUMENT_STAGES.map((stage) =>
          // A task that advances nothing before Dynamic, as Next.js's flush
          // (app-render.tsx:1115-1123): what the runtime stages scheduled
          // runs first.
          stage === RenderStage.Dynamic
            ? [{ run: () => {} }, { run: advance(stage) }]
            : [{ run: advance(stage) }],
        ).flat(),
      ];
      const stages = workUnitAsyncStorage.run(store, () =>
        runStagesSettlingOutput(steps, {
          cacheTasks: {
            hasPending: () => cacheTasks.pending > 0,
            waitForSettled: () => waitForStagedPrerenderCacheTasks(cacheTasks),
          },
          signal: neverAborted,
          waitSignal: neverAborted,
          bytesWritten: () => bytesWritten,
        }),
      );
      // A step that throws fails the render, and nothing is validated.
      void stages.catch(() => resolveChunks(null));
      return Promise.race([responseStream, stages.then(() => responseStream)]);
    },
  };
}

/**
 * Prerender a stage's shell from the request's Flight chunks, as Next.js's
 * `validateStaticShellAtStage`: the HTML render runs as the prerender of a
 * fallback shell under a `prerender` work unit, so its Client Components
 * render under `prerender-client` (an `io()` there hangs, sync IO aborts it),
 * and it stops at the end of the stage's chunks, leaving holes where later
 * stages wrote. No Server Component runs again.
 */
export async function renderDevShellStage(options: {
  stage: DevShellValidationStage;
  chunks: AccumulatedStreamChunks;
  route: string;
  /**
   * Render the document from `rscStream` as a fallback shell's prerender.
   * `isServerPartial` tells it the payload holds holes of its own.
   */
  renderHtml: (
    rscStream: ReadableStream<Uint8Array>,
    isServerPartial: boolean,
  ) => Promise<AppSsrRenderResult>;
}): Promise<DevShellValidationRender> {
  const stageChunks = options.chunks[options.stage];
  const allChunks = options.chunks[RenderStage.Dynamic];
  const isServerPartial = stageChunks.length < allChunks.length;
  const replay = createStageReplayStream(stageChunks, allChunks);
  const renderController = new AbortController();
  try {
    const result = await runInWorkStoreScope(() =>
      runWithWorkStoreRoute(options.route, () =>
        workUnitAsyncStorage.run(
          { type: "prerender", renderSignal: renderController.signal, route: options.route },
          () => options.renderHtml(replay.stream, isServerPartial),
        ),
      ),
    );
    const html = await new Response(result.htmlStream).text();
    // Loaded here, as app-page-render.ts loads it, to keep it out of the
    // request path.
    const { hasAppPprFallbackShellPrelude } = await import("./app-ppr-fallback-shell.js");
    const prelude = result.pprShellPrelude;
    return {
      prelude: hasAppPprFallbackShellPrelude(html) ? "full" : "empty",
      holes: prelude?.holes ?? [],
      syncIOError: prelude?.syncIOError ?? null,
      isServerPartial,
    };
  } catch {
    // Like Next.js's catch around the client prerender: a root that threw
    // still reports what the holes showed, which here is nothing more.
    return { prelude: "errored", holes: [], syncIOError: null, isServerPartial };
  } finally {
    renderController.abort();
    replay.release();
  }
}

/**
 * A Flight stream of a stage's chunks that stays open, as Next.js's
 * `createNodeStreamWithLateRelease`: the HTML prerender sees the stage's
 * output and waits on the rest, which leaves holes where later stages wrote.
 * `release` writes the rest and ends it once the prerender aborted, so the
 * Flight client never reads a stream cut short.
 */
export function createStageReplayStream(
  stageChunks: readonly Uint8Array[],
  allChunks: readonly Uint8Array[],
): { stream: ReadableStream<Uint8Array>; release: () => void } {
  let streamController!: ReadableStreamDefaultController<Uint8Array>;
  let released = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      for (const chunk of stageChunks) controller.enqueue(chunk);
    },
    cancel() {
      released = true;
    },
  });
  return {
    stream,
    release() {
      if (released) return;
      released = true;
      for (let index = stageChunks.length; index < allChunks.length; index++) {
        streamController.enqueue(allChunks[index]!);
      }
      streamController.close();
    },
  };
}
