/**
 * Graceful shutdown for the Node production server (`vinext start`, the
 * standalone `server.js` and custom entries that call `startProdServer`).
 *
 * Like `next start` and Next.js's standalone server
 * (packages/next/src/server/lib/start-server.ts), SIGINT and SIGTERM stop the
 * server accepting connections and let in-flight requests finish. Background
 * work handed to `waitUntil`, which includes `after()` callbacks, then
 * settles, as Next.js's `nextServer.close()` awaits its internal waitUntil.
 * The process exits with 128 + the signal number. Setting
 * `NEXT_MANUAL_SIG_HANDLE` leaves both signals to the app, as in Next.js.
 */
import type { Server } from "node:http";

type TerminationSignal = "SIGINT" | "SIGTERM";

const servers = new Set<Server>();
const backgroundWork = new Set<Promise<void>>();
let shutdownStarted = false;

/** Keep the process alive for `promise` during a graceful shutdown. */
export function trackBackgroundWork(promise: Promise<unknown>): void {
  // A rejection is the task's own failure. Like Next.js, log it rather than
  // let it surface as an unhandled rejection or stop the shutdown.
  const settled = Promise.resolve(promise).then(
    () => {},
    (error: unknown) => console.error(error),
  );
  backgroundWork.add(settled);
  void settled.then(() => backgroundWork.delete(settled));
}

/**
 * Settle the tracked background work, including work it schedules in turn, as
 * Next.js's AwaiterMulti.awaiting() does (server/after/awaiter.ts, v16.4.6).
 */
export async function drainBackgroundWork(): Promise<void> {
  while (backgroundWork.size > 0) await Promise.all(backgroundWork);
}

/**
 * The `close()` of a started production server. Next.js's `nextServer.close()`
 * awaits its internal waitUntil, `after()` callbacks included
 * (server/next-server.ts, createInternalWaitUntil and close, v16.4.6), and
 * `next start` calls it once its HTTP server stopped and in-flight requests
 * finished, since they can still schedule work
 * (server/lib/start-server.ts, the SIGINT/SIGTERM cleanup). This does the same
 * for a caller that closes the server itself, so nothing the requests left
 * running outlives it, such as a write into the build output it's about to
 * remove.
 *
 * The tracked work is the process's, not the server's: like the signal
 * shutdown, closing one server waits for every server's work.
 */
export function createProdServerClose(server: Server): () => Promise<void> {
  // Created now, so a server closed before close() is called still resolves.
  const closed = new Promise<void>((resolve) => server.once("close", () => resolve()));
  return async () => {
    if (server.listening) server.close();
    await closed;
    await drainBackgroundWork();
  };
}

/**
 * Make `server.close(callback)` call back once the server stopped and the
 * tracked background work settled, so a caller that holds only the HTTP
 * server (a custom server, a script, a test that then removes the build
 * output) closes it as `createProdServerClose` does. The "close" event itself
 * keeps Node's timing: it still means the server stopped.
 */
export function drainBackgroundWorkOnClose(server: Server): void {
  const close = server.close;
  server.close = function (this: Server, callback?: (error?: Error) => void) {
    return close.call(this, (error?: Error) => {
      if (callback) void drainBackgroundWork().then(() => callback(error));
    });
  } as Server["close"];
}

/** Close `server` gracefully when the process receives SIGINT or SIGTERM. */
export function closeServerOnTerminationSignals(server: Server): void {
  if (process.env.NEXT_MANUAL_SIG_HANDLE) return;
  // The listeners exist only while a server is open, so servers that were
  // started and closed again (tests, scripts) leave no handlers behind.
  if (servers.size === 0 && !shutdownStarted) {
    process.on("SIGINT", onTerminationSignal);
    process.on("SIGTERM", onTerminationSignal);
  }
  servers.add(server);
  server.once("close", () => {
    servers.delete(server);
    if (servers.size === 0 && !shutdownStarted) {
      process.off("SIGINT", onTerminationSignal);
      process.off("SIGTERM", onTerminationSignal);
    }
  });
}

function onTerminationSignal(signal: TerminationSignal): void {
  // Ctrl+C in a shell signals the whole process group, so the same shutdown
  // can be requested more than once.
  if (shutdownStarted) return;
  shutdownStarted = true;
  void shutDown(signal);
}

async function shutDown(signal: TerminationSignal): Promise<void> {
  // Tracked work may wait only on unreferenced handles, so hold the event
  // loop open until it settles.
  const keepAlive = setInterval(() => {}, 60_000);
  // In-flight requests can still schedule background work, so they finish
  // before it is awaited. Repeat for servers that finished starting, and work
  // scheduled, after the signal.
  do {
    await Promise.all([...servers].map(closeServer));
    await drainBackgroundWork();
  } while (servers.size > 0 || backgroundWork.size > 0);
  clearInterval(keepAlive);
  process.exit(signal === "SIGINT" ? 130 : 143);
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.once("close", () => resolve());
    // An app may already have called close(); its "close" still waits for
    // the open connections.
    if (server.listening) server.close();
  });
}
