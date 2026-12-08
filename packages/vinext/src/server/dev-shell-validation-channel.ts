/**
 * Carries dev shell validation errors (server/app-page-dev-shell-validation.ts)
 * from the RSC environment to the browser's dev overlay.
 *
 * Next.js validates after the response, so its errors can't travel in the
 * page's HTML: it sends them to the browser tab that loaded the document
 * (app-render.tsx `logMessagesAndSendErrorsToBrowser` :6543, through
 * `sendErrorsToBrowser(stream, htmlRequestId)`). vinext sends them over the
 * dev server's HMR channel. The browser may not be connected yet when a
 * validation ends, so the channel keeps each path's latest result and a
 * browser asks for it once it connects; one that's connected gets it as it
 * ends. Each result has an id, so a browser that gets it both ways reports it
 * once.
 *
 * The RSC environment reaches the channel through a global the dev server
 * sets (like server/dev-static-file-signal.ts). Where the RSC environment runs
 * apart from the dev server (workerd), there is none, and the errors are only
 * logged.
 */
import type { InitialDevServerErrorPayload } from "./dev-initial-server-error.js";

/** Sent to the browser: a path's validation result. */
export const DEV_SHELL_VALIDATION_EVENT = "vinext:shell-validation";
/** Sent by the browser once connected: the path whose latest result it wants. */
export const DEV_SHELL_VALIDATION_REPLAY_EVENT = "vinext:shell-validation-replay";

export type DevShellValidationPayload = {
  id: string;
  /** The request's pathname, as the browser's `location.pathname` reads it. */
  pathname: string;
  errors: InitialDevServerErrorPayload[];
};

type DevShellValidationSink = {
  begin(pathname: string): void;
  report(payload: DevShellValidationPayload): void;
};

type HotChannelClient = { send(event: string, payload?: unknown): void };

/** The part of Vite's HMR channel (`server.ws`) the channel uses. */
export type DevShellValidationHotChannel = {
  send(event: string, payload?: unknown): void;
  on(event: string, listener: (data: unknown, client: HotChannelClient) => void): void;
};

const SINK_KEY = Symbol.for("vinext.devShellValidationSink");

type SinkGlobal = typeof globalThis & { [SINK_KEY]?: DevShellValidationSink };

/** Install the channel on the dev server's HMR channel. */
export function installDevShellValidationChannel(hot: DevShellValidationHotChannel): void {
  const latest = new Map<string, DevShellValidationPayload>();
  (globalThis as SinkGlobal)[SINK_KEY] = {
    // A new validation replaces the path's last result, so a browser loading
    // the page meanwhile doesn't get errors that may be fixed.
    begin(pathname) {
      latest.delete(pathname);
    },
    report(payload) {
      if (payload.errors.length > 0) latest.set(payload.pathname, payload);
      else latest.delete(payload.pathname);
      hot.send(DEV_SHELL_VALIDATION_EVENT, payload);
    },
  };
  hot.on(DEV_SHELL_VALIDATION_REPLAY_EVENT, (data, client) => {
    const pathname =
      data !== null && typeof data === "object" && "pathname" in data
        ? (data as { pathname: unknown }).pathname
        : undefined;
    if (typeof pathname !== "string") return;
    const payload = latest.get(pathname);
    if (payload) client.send(DEV_SHELL_VALIDATION_EVENT, payload);
  });
}

function getSink(): DevShellValidationSink | undefined {
  return (globalThis as SinkGlobal)[SINK_KEY];
}

/** A validation of the path starts. */
export function beginDevShellValidation(pathname: string): void {
  getSink()?.begin(pathname);
}

/** Send a path's validation errors, none when it passed, to the browser. */
export function reportDevShellValidationErrors(pathname: string, errors: readonly Error[]): void {
  getSink()?.report({
    id: crypto.randomUUID(),
    pathname,
    errors: errors.map((error) => ({
      message: error.message,
      name: error.name,
      ...(error.stack ? { stack: error.stack } : {}),
    })),
  });
}
