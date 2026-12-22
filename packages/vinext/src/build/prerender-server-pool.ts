/**
 * Parallel prerender server pool.
 *
 * React SSR/RSC rendering during prerender is CPU-bound JS. vinext renders
 * every route by fetching it from a single in-process production server, so the
 * promise pool in `prerender.ts` only overlaps I/O — the actual rendering
 * serializes on one core. This module forks a pool of OS processes (one vinext
 * production server each, on its own ephemeral port) so the prerender phase can
 * spread rendering across cores, mirroring Next.js's static worker pool. The
 * caller load-balances per-route fetches across `ports`.
 *
 * child_process (not worker_threads) is deliberate: worker threads share the
 * process and contend badly for CPU on this workload (measured ~2× slower
 * per route and non-scaling), which is also why Next.js uses processes.
 */
import { fork, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "pathslash";
import { fileURLToPath } from "node:url";
import { PHASE_PRODUCTION_BUILD } from "vinext/shims/constants";
import { startProdServer } from "../server/prod-server.js";
import { FATAL_UNHANDLED_NEXT_API_EXIT_CODE } from "../server/socket-error-backstop.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_ENTRY = path.join(__dirname, "prerender-server-entry.js");

/**
 * Whether the forkable worker entry exists as a runnable `.js` sibling. False
 * when vinext runs from source (e.g. the test suite transpiles `.ts` on the
 * fly and a forked plain-node child can't load `.ts`); callers fall back to the
 * single in-process server. True in the published/built package.
 */
export function prerenderPoolAvailable(): boolean {
  return fs.existsSync(WORKER_ENTRY);
}

/** Hard cap on render processes. Beyond this the main thread (which collects
 * HTML and writes files) becomes the bottleneck, so more workers don't help. */
const MAX_POOL_SIZE = 8;
/** Don't fork a dedicated process unless a worker gets at least this many
 * routes — below this the fork + bundle-import startup cost outweighs the
 * parallel-render saving (measured: a 2-worker pool only reliably beats the
 * single server from ~50 routes/worker up). */
const MIN_ROUTES_PER_WORKER = 48;
/** Rough memory budget reserved for the main build process plus its in-process
 * prerender server. */
const APPROX_MAIN_PROCESS_BYTES = 768 * 1024 * 1024;
/** Rough memory budget per worker (a worker loads the whole server bundle).
 * Used with total system memory as a coarse upper bound on constrained machines
 * so K render processes don't OOM. Deliberately under-forks rather than risking
 * OOM; measured mid-size apps are usually lower (~260-380 MB/worker). */
const APPROX_BYTES_PER_WORKER = 768 * 1024 * 1024;
/** Per-worker readiness timeout. */
const WORKER_READY_TIMEOUT_MS = 60_000;
/** Best-effort close timeout so build cleanup is not blocked forever by a wedged child. */
const WORKER_CLOSE_TIMEOUT_MS = 5_000;
const PRERENDER_WORKER_TRANSPORT_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EPIPE",
  "UND_ERR_SOCKET",
]);
/** Windows has no SIGABRT: Node ends an aborted process (V8's heap-limit abort
 * included) with this exit code instead. */
const NODE_ABORT_EXIT_CODE = 134;
/** Windows ends a crashed process (an access violation, a stack overflow) with
 * its NTSTATUS error as the exit code, where POSIX kills it with a signal. */
const MIN_NTSTATUS_ERROR = 0xc0000000;

/** Whether a worker ended without running its own exit path. */
function endedAbnormally(code: number | null, signal: NodeJS.Signals | null): boolean {
  return signal !== null || code === NODE_ABORT_EXIT_CODE || (code ?? 0) >= MIN_NTSTATUS_ERROR;
}

export type PrerenderServerPool = {
  /** Ports of the forked render servers, for round-robin per-route fetches. */
  ports: number[];
  /**
   * Throw if any worker exited unexpectedly (i.e. not via `close()`). The
   * caller MUST call this after the render loop: a crashed worker makes every
   * route routed to it fail with a connection error, which the per-route
   * handler records as a (non-fatal) error — without this check the build
   * would emit partial output and still exit 0. Mirrors the single-process
   * design, where a server crash takes the whole build down loudly.
   */
  assertHealthy: () => void;
  /**
   * Record a failed fetch to a render worker. This closes the tiny ordering gap
   * where the request can fail before Node has delivered the child `exit` event.
   */
  recordRenderError: (err: unknown) => void;
  /** Kill every forked server. Safe to call more than once. */
  close: () => Promise<void>;
};

/** A started prerender production server and its health checks. */
export type PrerenderProdServer = {
  port: number;
  /** Throw if the server's process exited unexpectedly. */
  assertHealthy: () => void;
  /** Record a failed fetch to this server (see {@link PrerenderServerPool}). */
  recordRenderError: (err: unknown) => void;
  close: () => Promise<void>;
};

type PrerenderServerOptions = {
  rscEntryPath?: string;
  serverDir?: string;
  serverEntryPath?: string;
};

/**
 * Start the production server the prerender phase talks to.
 *
 * Like Next.js's static workers, application modules run in a forked process
 * rather than the build process. Handles that a user module opens at import
 * time (timers, database pools, sockets) then end with the child, instead of
 * keeping `vite build` alive after it reports completion. Falls back to an
 * in-process server when the forkable entry is unavailable (running from
 * source).
 */
export async function startPrerenderProdServer(
  outDir: string,
  options: PrerenderServerOptions = {},
): Promise<PrerenderProdServer> {
  if (prerenderPoolAvailable()) {
    const pool = await startPrerenderServerPool(outDir, 1, { ...options, silent: false });
    return {
      port: pool.ports[0]!,
      assertHealthy: pool.assertHealthy,
      recordRenderError: pool.recordRenderError,
      close: pool.close,
    };
  }
  const { server, port } = await startProdServer({
    port: 0,
    host: "127.0.0.1",
    outDir,
    ...options,
    noCompression: true,
    purpose: "prerender",
  });
  return {
    port,
    assertHealthy() {},
    recordRenderError() {},
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Choose how many render processes to fork for `routeCount` routes.
 *
 * Returns 1 to mean "don't fork — render in-process as before" (small apps,
 * single/dual-core, low memory, or an explicit `--prerender-concurrency 1`).
 * `maxOverride` comes from `--prerender-concurrency`, which caps both the
 * number of in-flight route fetches and the worker count (the default is capped
 * at `min(cores, 8)`).
 */
export function resolvePrerenderPoolSize(routeCount: number, maxOverride?: number): number {
  const cores = Math.max(1, os.availableParallelism());
  // Leave one core for the main thread (fetch + file writes) and OS.
  const byCores = Math.max(1, Math.min(cores - 1, MAX_POOL_SIZE));
  // Cap by total memory, reserving room for the main process/in-process server
  // first. This is still a coarse upper bound (not live free memory), so worker
  // OOMs remain fatal via assertHealthy().
  const memoryForWorkers = Math.max(0, os.totalmem() - APPROX_MAIN_PROCESS_BYTES);
  const byMemory = Math.max(1, Math.floor(memoryForWorkers / APPROX_BYTES_PER_WORKER));
  const cap = maxOverride && maxOverride > 0 ? Math.min(maxOverride, byCores) : byCores;
  const byRoutes = Math.floor(routeCount / MIN_ROUTES_PER_WORKER);
  return Math.max(1, Math.min(cap, byMemory, byRoutes));
}

function getErrorCauseCode(err: unknown): string | undefined {
  if (!(err instanceof Error)) return undefined;
  const cause = err.cause as { code?: unknown } | undefined;
  return typeof cause?.code === "string" ? cause.code : undefined;
}

function isWorkerTransportError(err: unknown): boolean {
  const code = getErrorCauseCode(err);
  if (code && PRERENDER_WORKER_TRANSPORT_ERROR_CODES.has(code)) return true;
  // A render-worker fetch transport failure means the route response was never
  // produced. Fail loud even if the worker exit has not been observed yet.
  return err instanceof TypeError && err.message === "fetch failed";
}

/**
 * Fork `size` production servers against `outDir` and resolve once all are
 * listening. Each child reports its port over IPC. Rejects (and tears down any
 * already-started children) if any child fails to come up.
 */
export async function startPrerenderServerPool(
  outDir: string,
  size: number,
  options: PrerenderServerOptions & { entry?: string; silent?: boolean } = {},
): Promise<PrerenderServerPool> {
  const { entry = WORKER_ENTRY, rscEntryPath, serverDir, serverEntryPath, silent = true } = options;
  const children: ChildProcess[] = [];
  let shuttingDown = false;
  let crash: { port?: number; code: number | null; signal: NodeJS.Signals | null } | null = null;
  let renderTransportError: Error | null = null;

  const close = async (): Promise<void> => {
    shuttingDown = true;
    await Promise.all(children.map(closeChild));
  };

  try {
    const readies = Array.from({ length: size }, () => {
      const child = fork(entry, [], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          VINEXT_PRERENDER: "1",
          NEXT_PHASE: PHASE_PRODUCTION_BUILD,
          VINEXT_PRERENDER_OUTDIR: outDir,
          ...(rscEntryPath ? { VINEXT_PRERENDER_RSC_ENTRY_PATH: rscEntryPath } : {}),
          ...(serverDir ? { VINEXT_PRERENDER_SERVER_DIR: serverDir } : {}),
          ...(serverEntryPath ? { VINEXT_PRERENDER_SERVER_ENTRY_PATH: serverEntryPath } : {}),
          ...(silent ? {} : { VINEXT_PRERENDER_SERVER_LOG: "1" }),
          // enablePrerenderSourceMaps turns source maps on in the build
          // process at runtime; carry that over to the child.
          ...(process.sourceMapsEnabled ? { VINEXT_PRERENDER_SOURCE_MAPS: "1" } : {}),
        },
        // Inherit stdout/stderr so server-side errors surface; keep IPC.
        stdio: ["ignore", "inherit", "inherit", "ipc"],
      });
      children.push(child);

      return new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error("[vinext] prerender render server did not start within 60s"));
        }, WORKER_READY_TIMEOUT_MS);

        const cleanupStartupListeners = () => {
          clearTimeout(timer);
          child.off("message", onMessage);
          child.off("error", onError);
          child.off("exit", onStartupExit);
        };
        const onMessage = (msg: { type?: unknown; port?: unknown; error?: unknown }) => {
          // Application code also runs in the child and may use its IPC channel;
          // only vinext's own startup messages settle the worker.
          if (msg?.type === "vinext:prerender-server-ready" && typeof msg.port === "number") {
            cleanupStartupListeners();
            const port = msg.port;
            // Once ready, a later exit before close() is a crash — record it so
            // assertHealthy() can fail the build instead of shipping partial output.
            // An exit seen during close() is one too unless close() caused it:
            // close() kills with SIGKILL, so any exit code or other signal means
            // the worker had already exited (e.g. a fatal error after the last
            // response) before its exit was observed. A SIGKILL death racing
            // close() (an OOM kill) can't be told apart from close()'s.
            child.once("exit", (code, signal) => {
              const closedByUs = code === null && signal === "SIGKILL";
              if (!crash && (!shuttingDown || !closedByUs)) {
                // First crash is enough to fail the build; keep the earliest
                // port/code in the error rather than collecting every exit.
                crash = { port, code, signal };
              }
            });
            resolve(port);
          } else if (msg?.type === "vinext:prerender-server-error") {
            cleanupStartupListeners();
            reject(
              new Error(
                `[vinext] prerender render server failed: ${typeof msg.error === "string" ? msg.error : "unknown"}`,
              ),
            );
          }
        };
        const onError = (err: Error) => {
          cleanupStartupListeners();
          reject(err);
        };
        const onStartupExit = (code: number | null, signal: NodeJS.Signals | null) => {
          if (code !== null || signal !== null) {
            cleanupStartupListeners();
            reject(
              new Error(
                `[vinext] prerender render server exited during startup (code ${code}, signal ${signal})`,
              ),
            );
          }
        };

        child.on("message", onMessage);
        child.once("error", onError);
        // A child killed by signal reports code === null; reject on either so an
        // OOM-killed (SIGKILL) startup fails fast instead of waiting out the 60s
        // readiness timeout.
        child.once("exit", onStartupExit);
      });
    });

    const ports = await Promise.all(readies);
    const recordRenderError = (err: unknown): void => {
      if (!renderTransportError && isWorkerTransportError(err)) {
        renderTransportError = err instanceof Error ? err : new Error(String(err));
      }
    };
    const assertHealthy = (): void => {
      if (crash) {
        // A worker that ended abnormally (by a signal on POSIX, like the OOM
        // killer's SIGKILL or V8's heap-limit abort, or with an abort or crash
        // exit code on Windows) printed nothing useful; any other exit code
        // means it ran its own exit path, which may have printed an error to
        // the inherited stderr.
        const reason = endedAbnormally(crash.code, crash.signal)
          ? `This is often an out-of-memory kill — try a lower --prerender-concurrency.`
          : crash.code === FATAL_UNHANDLED_NEXT_API_EXIT_CODE
            ? `A Next.js API that uses exceptions to signal framework behavior was uncaught; its error is printed above.`
            : `Any error it printed is above.`;
        throw new Error(
          `[vinext] A prerender render worker (port ${crash.port}) exited unexpectedly ` +
            `(code ${crash.code}, signal ${crash.signal}) during the build. ` +
            `Prerender output is incomplete; failing the build. ${reason}`,
        );
      }
      if (renderTransportError) {
        const causeCode = getErrorCauseCode(renderTransportError);
        throw new Error(
          `[vinext] A prerender render worker request failed` +
            (causeCode ? ` (${causeCode})` : "") +
            ` before the worker exit was observed. ` +
            `Prerender output is incomplete; failing the build. ` +
            `This is often an out-of-memory kill — try a lower --prerender-concurrency.`,
        );
      }
    };
    return { ports, assertHealthy, recordRenderError, close };
  } catch (err) {
    await close();
    throw err;
  }
}

async function closeChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;

  const exited = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, WORKER_CLOSE_TIMEOUT_MS);
    timer.unref?.();
    const finish = () => {
      clearTimeout(timer);
      resolve();
    };
    child.once("exit", finish);
    if (child.exitCode !== null || child.signalCode !== null) finish();
  });

  if (!child.killed) child.kill("SIGKILL");
  await exited;
}
