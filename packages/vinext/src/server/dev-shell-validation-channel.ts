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
 * apart from the dev server (workerd), there is none: the generated RSC entry
 * hands its module runner's HMR channel over (`setDevShellValidationTransport`),
 * and the messages reach the dev server through the environment's channel,
 * which relays them to the same sink.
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

/**
 * Sent by an RSC environment that runs apart from the dev server, over its
 * module runner's HMR channel: a validation began or ended.
 */
export const DEV_SHELL_VALIDATION_SERVER_EVENT = "vinext:shell-validation-server";

export type DevShellValidationServerMessage =
  | { type: "begin"; pathname: string }
  | { type: "report"; payload: DevShellValidationPayload };

/** The part of a module runner's `import.meta.hot` the transport uses. */
export type DevShellValidationTransport = {
  send(event: string, payload?: unknown): void;
};

/** The part of a Vite environment's HMR channel (`environment.hot`) the relay uses. */
export type DevShellValidationEnvironmentChannel = {
  on(event: string, listener: (data: unknown) => void): void;
};

const SINK_KEY = Symbol.for("vinext.devShellValidationSink");
const TRANSPORT_KEY = Symbol.for("vinext.devShellValidationTransport");

type SinkGlobal = typeof globalThis & {
  [SINK_KEY]?: DevShellValidationSink;
  [TRANSPORT_KEY]?: DevShellValidationTransport;
};

/**
 * Install the channel on the dev server's HMR channel, relaying what the
 * server environments' channels send (`environments`), as from workerd.
 */
export function installDevShellValidationChannel(
  hot: DevShellValidationHotChannel,
  environments: readonly DevShellValidationEnvironmentChannel[] = [],
): void {
  const latest = new Map<string, DevShellValidationPayload>();
  const sink: DevShellValidationSink = {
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
  (globalThis as SinkGlobal)[SINK_KEY] = sink;
  for (const environment of environments) {
    environment.on(DEV_SHELL_VALIDATION_SERVER_EVENT, (data) => {
      const message = readServerMessage(data);
      if (message?.type === "begin") sink.begin(message.pathname);
      else if (message?.type === "report") sink.report(message.payload);
    });
  }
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

function readServerMessage(data: unknown): DevShellValidationServerMessage | null {
  if (data === null || typeof data !== "object") return null;
  const message = data as { type?: unknown; pathname?: unknown; payload?: unknown };
  if (message.type === "begin" && typeof message.pathname === "string") {
    return { type: "begin", pathname: message.pathname };
  }
  if (
    message.type !== "report" ||
    message.payload === null ||
    typeof message.payload !== "object"
  ) {
    return null;
  }
  const payload = message.payload as Partial<DevShellValidationPayload>;
  if (
    typeof payload.id !== "string" ||
    typeof payload.pathname !== "string" ||
    !Array.isArray(payload.errors)
  ) {
    return null;
  }
  return {
    type: "report",
    payload: { id: payload.id, pathname: payload.pathname, errors: payload.errors },
  };
}

/**
 * Hand over the module runner's HMR channel of an RSC environment, which the
 * generated RSC entry does in dev. Used where the dev server's sink isn't in
 * this runtime.
 */
export function setDevShellValidationTransport(transport: DevShellValidationTransport): void {
  (globalThis as SinkGlobal)[TRANSPORT_KEY] = transport;
}

/**
 * Deliver a message to the dev server's sink: directly where it lives in this
 * runtime, else over the RSC entry's HMR channel. With neither, the errors
 * are only logged.
 */
function deliver(message: DevShellValidationServerMessage): void {
  const globals = globalThis as SinkGlobal;
  const sink = globals[SINK_KEY];
  if (sink) {
    if (message.type === "begin") sink.begin(message.pathname);
    else sink.report(message.payload);
    return;
  }
  globals[TRANSPORT_KEY]?.send(DEV_SHELL_VALIDATION_SERVER_EVENT, message);
}

/** A validation of the path starts. */
export function beginDevShellValidation(pathname: string): void {
  deliver({ type: "begin", pathname });
}

/** Send a path's validation errors, none when it passed, to the browser. */
export function reportDevShellValidationErrors(pathname: string, errors: readonly Error[]): void {
  deliver({
    type: "report",
    payload: {
      id: crypto.randomUUID(),
      pathname,
      errors: errors.map((error) => ({
        message: error.message,
        name: error.name,
        ...(error.stack ? { stack: error.stack } : {}),
      })),
    },
  });
}
