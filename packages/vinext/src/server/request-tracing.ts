import { getOrCreateAls } from "vinext/shims/internal/als-registry";
import { deferUntilStreamConsumed } from "./defer-until-stream-consumed.js";
import {
  isFullyBufferedBody,
  markFullyBufferedBody,
  preserveFullyBufferedBodyMetadata,
} from "./fully-buffered-response.js";
import {
  VINEXT_TRACE_BUFFERED_BODY_HEADER,
  VINEXT_TRACE_ERROR_HEADER,
  VINEXT_TRACE_ROUTE_HEADER,
} from "./headers.js";
import type { FrameworkSpan } from "./framework-tracer.js";
import { frameworkTracer } from "./tracer.js";
import { fromFetchRequestMethod } from "./fetch-forbidden-method.js";
import { getResponseStartCompletion } from "./response-start-tracing.js";

type ActiveRequestTrace = {
  /** Give the request span another parent, if it hasn't started yet. */
  continueTraceContext?(carrier: Headers): void;
  recordError(error: Error): void;
  /** Run `callback` in the context the request span started in (its parent's). */
  runInParentContext?: <T>(callback: () => T) => T;
  setRoute(route: string | undefined, isRsc?: boolean, replace?: boolean): void;
  /** When the request was received (epoch milliseconds). */
  startTime?: number;
};

type RequestTraceInput<T> = {
  callback: () => Promise<T>;
  /** Trace an intentional in-process request as a separate propagated request segment. */
  detached?: boolean;
  getStatus(result: T | undefined): number | undefined;
  headers: Headers;
  isRsc?: boolean;
  method: string;
  /**
   * When the request was received (see `getRequestReceivedTime`), if that was
   * before the request is traced, e.g. while `instrumentation.ts` registered.
   */
  receivedAt?: number;
  target: string;
};

const activeRequestTrace = getOrCreateAls<ActiveRequestTrace>("vinext.requestTracing.als");

/**
 * Run middleware beside the request span rather than inside it, in the context
 * the request span started in, as Next.js runs middleware separately from the
 * render. Outside a traced request, middleware continues the trace context its
 * request carries.
 */
export function runInFrameworkRequestParentContext<T>(headers: Headers, callback: () => T): T {
  const runInParentContext = activeRequestTrace.getStore()?.runInParentContext;
  if (runInParentContext) return runInParentContext(callback);
  return frameworkTracer.runWithDetachedContext(() =>
    frameworkTracer.withPropagatedContext(headers, callback),
  );
}

/** The current time, in epoch milliseconds: when a request is received. */
export function getRequestReceivedTime(): number {
  return performance.timeOrigin + performance.now();
}

/** When the active traced request was received (epoch milliseconds). */
export function getFrameworkRequestStartTime(): number | undefined {
  return activeRequestTrace.getStore()?.startTime;
}

/**
 * Make the active request span continue the trace context in `carrier`, like
 * a render whose request carries the trace context middleware forwarded to it.
 * Has no effect once the request span has started.
 */
export function continueFrameworkRequestTrace(carrier: Headers): void {
  activeRequestTrace.getStore()?.continueTraceContext?.(carrier);
}

export function setFrameworkRequestRoute(route: string | undefined, isRsc?: boolean): void {
  activeRequestTrace.getStore()?.setRoute(route, isRsc);
}

/** Relabel a request that routing rejected after it recorded the matched route. */
export function replaceFrameworkRequestRoute(route: string): void {
  activeRequestTrace.getStore()?.setRoute(route, undefined, true);
}

/** Forget the recorded route when routing resumes after rejecting it. */
export function resetFrameworkRequestRoute(): void {
  activeRequestTrace.getStore()?.setRoute(undefined, undefined, true);
}

function updateResponseHeader(
  response: Response,
  name: string,
  value: string | undefined,
): Response {
  try {
    if (value === undefined) response.headers.delete(name);
    else response.headers.set(name, value);
    return response;
  } catch {
    // Fetch/service-binding responses may have immutable headers.
  }
  const rebuilt = preserveFullyBufferedBodyMetadata(
    response,
    new Response(response.body, response as ResponseInit),
  );
  if (value === undefined) rebuilt.headers.delete(name);
  else rebuilt.headers.set(name, value);
  return rebuilt;
}

export async function captureFrameworkRequestRoute<T>(
  callback: () => Promise<T>,
  onRoute?: (route: string | undefined) => void,
): Promise<{ result: T; route: string | undefined }> {
  let route: string | undefined;
  const result = await activeRequestTrace.run(
    {
      recordError() {},
      setRoute(nextRoute, _isRsc, replace) {
        if (replace || (route === undefined && nextRoute !== undefined)) {
          route = nextRoute;
          onRoute?.(nextRoute);
        }
      },
    },
    callback,
  );
  return { result, route };
}

export function attachFrameworkRequestRoute(
  response: Response,
  route: string | undefined,
): Response {
  return updateResponseHeader(
    updateResponseHeader(
      response,
      VINEXT_TRACE_BUFFERED_BODY_HEADER,
      isFullyBufferedBody(response) ? "1" : undefined,
    ),
    VINEXT_TRACE_ROUTE_HEADER,
    route ? encodeURIComponent(route) : undefined,
  );
}

export function clearFrameworkRequestError(response: Response): Response {
  return updateResponseHeader(response, VINEXT_TRACE_ERROR_HEADER, undefined);
}

export function attachFrameworkRequestError(response: Response, error: unknown): Response {
  const descriptor =
    error instanceof Error
      ? { message: error.message.slice(0, 2048), name: error.name.slice(0, 128) }
      : { message: String(error).slice(0, 2048), name: typeof error };
  return updateResponseHeader(
    response,
    VINEXT_TRACE_ERROR_HEADER,
    encodeURIComponent(JSON.stringify(descriptor)),
  );
}

export function consumeFrameworkRequestRoute(response: Response): Response {
  const fullyBuffered = response.headers.get(VINEXT_TRACE_BUFFERED_BODY_HEADER) === "1";
  const encodedRoute = response.headers.get(VINEXT_TRACE_ROUTE_HEADER);
  if (encodedRoute !== null) {
    try {
      const route = decodeURIComponent(encodedRoute);
      if (route.startsWith("/")) setFrameworkRequestRoute(route);
    } catch {
      // Treat a malformed internal response header as absent.
    }
  }
  const encodedError = response.headers.get(VINEXT_TRACE_ERROR_HEADER);
  if (encodedError !== null) {
    try {
      const descriptor = JSON.parse(decodeURIComponent(encodedError)) as {
        message?: unknown;
        name?: unknown;
      };
      if (typeof descriptor.message === "string" && typeof descriptor.name === "string") {
        const error = new Error(descriptor.message);
        error.name = descriptor.name;
        activeRequestTrace.getStore()?.recordError(error);
      }
    } catch {
      // Treat malformed internal exception metadata as absent.
    }
  }
  const cleaned = updateResponseHeader(
    updateResponseHeader(
      updateResponseHeader(response, VINEXT_TRACE_BUFFERED_BODY_HEADER, undefined),
      VINEXT_TRACE_ROUTE_HEADER,
      undefined,
    ),
    VINEXT_TRACE_ERROR_HEADER,
    undefined,
  );
  return fullyBuffered ? markFullyBufferedBody(cleaned) : cleaned;
}

type RequestTraceState = {
  carriedError: Error | undefined;
  route: string | undefined;
  isRsc: boolean;
  runInParentContext: <T>(callback: () => T) => T;
  span: FrameworkSpan;
  startTime: number;
};

/**
 * Build the request's trace store outside `traceFrameworkRequest`'s scopes, so
 * its methods close over `state` alone. Defined inline, they would share the
 * callback's closure context, which holds the request's `Response` (`result`
 * and the resolved `resultPromise`). On workerd every async context frame that
 * carries the store holds it through a strong handle, and a fully buffered
 * response's body stream, created inside the store's frame, keeps that frame:
 * the request and its response would never be collected.
 */
function createActiveRequestTrace(state: RequestTraceState): ActiveRequestTrace {
  return {
    continueTraceContext(carrier) {
      state.span.continueTraceContext(carrier);
    },
    runInParentContext: state.runInParentContext,
    startTime: state.startTime,
    recordError(error) {
      state.carriedError = error;
    },
    setRoute(nextRoute, nextIsRsc, replace) {
      if (replace || (state.route === undefined && nextRoute !== undefined)) {
        state.route = nextRoute;
      }
      if (nextIsRsc !== undefined) state.isRsc = nextIsRsc;
    },
  };
}

export function traceFrameworkRequest<T>(input: RequestTraceInput<T>): Promise<T> {
  if (activeRequestTrace.getStore() && !input.detached) return input.callback();

  // On Node a TRACE request's Fetch Request carries a stand-in method; trace
  // the method the client sent.
  const method = fromFetchRequestMethod(input.method.toUpperCase());
  const trace = () =>
    frameworkTracer.withPropagatedContext(input.headers, () => {
      const startTime = getRequestReceivedTime();
      const parentSpan = frameworkTracer.getActiveScopeSpan();
      const runInParentContext = frameworkTracer.captureActiveContext();
      let resolveResult!: (result: T) => void;
      let rejectResult!: (error: unknown) => void;
      const resultPromise = new Promise<T>((resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
      });
      const tracedRequest = frameworkTracer.trace(
        {
          attributes: {
            "http.method": method,
            "http.target": input.target,
          },
          // Middleware may still forward another trace context to the render.
          deferStart: true,
          kind: "server",
          name: method,
          startTime,
          type: "BaseServer.handleRequest",
        },
        async (span) => {
          const state: RequestTraceState = {
            carriedError: undefined,
            route: undefined,
            isRsc: input.isRsc ?? false,
            runInParentContext,
            span,
            startTime: input.receivedAt ?? startTime,
          };
          let result: T | undefined;
          let spanFinalized = false;
          const finalizeSpan = () => {
            if (spanFinalized) return;
            spanFinalized = true;
            finalizeFrameworkRequestSpan({
              carriedError: state.carriedError,
              input,
              isRsc: state.isRsc,
              method,
              parentSpan,
              result,
              route: state.route,
              span,
            });
          };
          try {
            result = await activeRequestTrace.run(createActiveRequestTrace(state), input.callback);
            finalizeSpan();
            if (
              result instanceof Response &&
              result.body &&
              !result.body.locked &&
              !isFullyBufferedBody(result)
            ) {
              let finishBody!: () => void;
              let failBody!: (error: unknown) => void;
              const bodyCompletion = new Promise<void>((resolve, reject) => {
                finishBody = resolve;
                failBody = reject;
              });
              result = wrapResponseBody(result, finishBody, failBody) as T;
              resolveResult(result);
              await bodyCompletion;
              return result;
            }
            resolveResult(result);
            if (result instanceof Response) {
              await getResponseStartCompletion(result);
            }
            return result;
          } catch (error) {
            finalizeSpan();
            rejectResult(error);
            throw error;
          }
        },
      );
      void tracedRequest.catch(() => {});
      return resultPromise;
    });
  return input.detached ? frameworkTracer.runWithDetachedContext(trace) : trace();
}

function finalizeFrameworkRequestSpan<T>(options: {
  carriedError: Error | undefined;
  input: RequestTraceInput<T>;
  isRsc: boolean;
  method: string;
  parentSpan: ReturnType<typeof frameworkTracer.getActiveScopeSpan>;
  result: T | undefined;
  route: string | undefined;
  span: NonNullable<ReturnType<typeof frameworkTracer.getActiveScopeSpan>>;
}): void {
  const { carriedError, input, isRsc, method, parentSpan, result, route, span } = options;
  const status = input.getStatus(result);
  span.setAttributes({ "http.status_code": status, "next.rsc": isRsc });
  if (status !== undefined && status >= 500) {
    span.setErrorStatus();
    span.setAttribute("error.type", String(status));
  }
  if (carriedError) {
    span.recordException(carriedError);
    if (status === undefined || status < 500) {
      span.setAttribute("error.type", carriedError.name);
      span.setErrorStatus(carriedError.message);
    }
  }
  const name = route
    ? `${isRsc ? "RSC " : ""}${method} ${route}`
    : `${isRsc ? "RSC " : ""}${method}`;
  if (route) {
    span.setAttributes({ "http.route": route, "next.route": route });
    parentSpan?.setAttribute("http.route", route);
  }
  span.updateName(name);
}

function wrapResponseBody(
  response: Response,
  onConsumed: () => void,
  onError: (error: unknown) => void,
): Response {
  // Workerd accepts a Response as ResponseInit and copies its host-only state,
  // including cf, WebSocket, and encodeBody. A plain init object would reset
  // encodeBody to "automatic" and could double-encode an already encoded body.
  return new Response(
    deferUntilStreamConsumed(response.body!, onConsumed, onError),
    response as ResponseInit,
  );
}
