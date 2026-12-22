import { resolveAppPageSpecialError } from "./app-page-execution.js";
import {
  isNavigationSignalError,
  isValidNavigationSignalError,
} from "../utils/navigation-signal.js";
import { isAppRenderAbortError } from "./app-render-abort-error.js";
import { getProperError } from "./proper-error.js";
import {
  deferPrerenderAttemptDebugError,
  logOrDeferRenderError,
  notePrerenderAttemptRenderError,
  runWhenPrerenderAttemptKept,
} from "./prerender-attempt-errors.js";
import { logPrerenderPageError } from "./prerender-error-log.js";
import { isReactLargeShellError } from "./react-large-shell-error.js";
import { logRequestError } from "./request-error-log.js";
import { rewriteClientHookError } from "vinext/shims/client-hook-error";
import { isStaticGenerationAccessError } from "vinext/shims/internal/headers-state";

type DigestError = Error & { digest?: string };
const ORIGINAL_SERVER_ERROR = Symbol.for("vinext.originalServerError");

type RscRequestInfo = {
  path: string;
  method: string;
  headers: Record<string, string>;
};

type RscErrorContext = {
  routerKind: "App Router";
  routePath: string;
  routeType: "render" | "action";
  renderSource?: "react-server-components" | "react-server-components-payload" | "server-rendering";
  revalidateReason: "on-demand" | "stale" | undefined;
};

type RscErrorReporter = (
  error: unknown,
  requestInfo: RscRequestInfo,
  errorContext: RscErrorContext,
) => void;

type CreateRscOnErrorHandlerOptions = {
  attachDigest?: boolean;
  errorContext: RscErrorContext | null;
  /**
   * The errors this request already logged, shared by its handlers so an error
   * reaching more than one, such as in the RSC and then the SSR pass, is logged
   * once. Like Next.js, a digest alone does not mean an error was logged: user
   * code can set its own. Request-scoped, as a failed module evaluation throws
   * the same error on every request. Defaults to this handler's own.
   */
  loggedErrors?: WeakSet<object>;
  nodeEnv?: string;
  reportRequestError: RscErrorReporter;
  requestInfo: RscRequestInfo | null;
};

export function hasDigest(error: unknown): error is { digest: unknown } {
  return Boolean(error && typeof error === "object" && "digest" in error);
}

const BAILOUT_TO_CSR_DIGEST = "BAILOUT_TO_CLIENT_SIDE_RENDERING";
const DYNAMIC_SERVER_USAGE_DIGEST = "DYNAMIC_SERVER_USAGE";

/**
 * vinext's mirror of Next.js's `getDigestForWellKnownError`: returns the digest
 * string only when the error is a genuine control-flow signal — a redirect,
 * notFound/HTTP-access fallback, bail-out-to-client-side-rendering, or
 * dynamic-server-usage throw. Any other digest (e.g. a hashed digest stamped on
 * a real error, or an obfuscated digest transported from a nested boundary)
 * returns undefined so the caller still reports it as a real error. Mere
 * presence of a `digest` field is NOT enough — that conflation swallowed a class
 * of server render errors with no instrumentation/telemetry.
 */
export function getDigestForWellKnownError(error: unknown): string | undefined {
  if (!hasDigest(error)) {
    return undefined;
  }
  const digest = String(error.digest);
  if (
    isNavigationSignalError(error) ||
    digest === BAILOUT_TO_CSR_DIGEST ||
    digest === DYNAMIC_SERVER_USAGE_DIGEST
  ) {
    return digest;
  }
  return undefined;
}

/**
 * Next.js hashes a thrown string as is, and other values once they are an
 * Error (packages/next/src/server/app-render/create-error-handler.tsx).
 */
function getThrownValueDigest(error: unknown): string {
  if (typeof error === "string") return errorDigest(error);
  const properError = getProperError(error);
  return errorDigest(properError.message + (properError.stack || ""));
}

/**
 * djb2 hash matching Next.js's string-hash package for RSC error digests.
 */
export function errorDigest(input: string): string {
  let hash = 5381;
  for (let i = input.length - 1; i >= 0; i--) {
    hash = (hash * 33) ^ input.charCodeAt(i);
  }
  return (hash >>> 0).toString();
}

/**
 * The message React 19.3's production Flight client gives a Server Components
 * error in the browser (minified error #441). Sanitized errors that vinext
 * serializes itself, such as the error passed to app/global-error, use the
 * same text so they read the same as errors React reconstructs.
 */
export const PRODUCTION_SERVER_COMPONENTS_ERROR_MESSAGE =
  "Minified React error #441; visit https://react.dev/errors/441 for the full message or use the non-minified dev environment for full errors and additional helpful warnings.";

export function sanitizeErrorForClient(error: unknown, nodeEnv = process.env.NODE_ENV): unknown {
  if (resolveAppPageSpecialError(error)) {
    return error;
  }

  if (nodeEnv !== "production") {
    return error;
  }

  const sanitized: DigestError = new Error(PRODUCTION_SERVER_COMPONENTS_ERROR_MESSAGE);
  sanitized.digest = hasDigest(error) ? String(error.digest) : getThrownValueDigest(error);
  Object.defineProperty(sanitized, ORIGINAL_SERVER_ERROR, {
    configurable: false,
    enumerable: false,
    value: error,
    writable: false,
  });
  return sanitized;
}

/** The error a handler reports: the original behind a sanitized one. */
function getReportableRscError(error: unknown): unknown {
  return error && typeof error === "object" && ORIGINAL_SERVER_ERROR in error
    ? Reflect.get(error, ORIGINAL_SERVER_ERROR)
    : error;
}

function isClientSerializationError(error: unknown, nodeEnv: string | undefined): boolean {
  return (
    nodeEnv !== "production" &&
    error instanceof Error &&
    error.message.includes(
      "Only plain objects, and a few built-ins, can be passed to Client Components",
    )
  );
}

/**
 * Whether `createRscOnErrorHandler` passes `error` to `onRequestError`, given
 * a request to report it on. A thrown string, a cancellation, a well-known
 * control-flow digest (by prefix) and dev's serialization hint are not.
 */
export function isRscErrorReported(
  error: unknown,
  nodeEnv: string | undefined = process.env.NODE_ENV,
): boolean {
  const reportableError = getReportableRscError(error);
  if (typeof reportableError === "string") return false;
  if (isAppRenderAbortError(error) || isAppRenderAbortError(reportableError)) return false;
  if (
    (getDigestForWellKnownError(error) ?? getDigestForWellKnownError(reportableError)) !== undefined
  ) {
    return false;
  }
  return !isClientSerializationError(error, nodeEnv);
}

export function createRscOnErrorHandler(
  options: CreateRscOnErrorHandlerOptions,
): (error: unknown) => string | undefined {
  let loggedPrerenderErrors: Set<unknown> | undefined;
  const loggedErrors = options.loggedErrors ?? new WeakSet<object>();
  const wasLogged = (error: unknown): boolean => {
    if ((typeof error !== "object" && typeof error !== "function") || error === null) return false;
    if (loggedErrors.has(error)) return true;
    loggedErrors.add(error);
    return false;
  };
  // A Cache Components prerender renders a page again when its first render
  // errors, in RSC or SSR, as Next.js ignores both prospective renders' errors.
  // A failing RSC render reaches SSR too, so only RSC notes its malformed
  // navigation signals, which print once in debug builds.
  const isRscRender = options.errorContext?.renderSource !== "server-rendering";
  // Prerender uses production bundles, but failures must reach the build
  // terminal even when speculative rendering skips the route. Instrumentation
  // alone is a no-op without a user hook. A digest may come from sanitization
  // or user code, so deduplicate by the original error, not digest presence.
  // Worded as `next build` reports a failed page (export/worker.ts), which
  // logs any thrown value, a string or `null` too, as an Error, once per page:
  // an object goes in the request's shared set, so the RSC and SSR passes'
  // handlers log it once; a primitive, which a WeakSet can't hold, in this
  // handler's own set.
  const logPrerenderError = (reportableError: unknown, properError: Error): void => {
    let release: () => void;
    if (
      (typeof reportableError === "object" && reportableError !== null) ||
      typeof reportableError === "function"
    ) {
      if (wasLogged(reportableError)) return;
      const key: object = reportableError;
      release = () => loggedErrors.delete(key);
    } else {
      if (loggedPrerenderErrors?.has(reportableError)) return;
      const logged = (loggedPrerenderErrors ??= new Set());
      logged.add(reportableError);
      release = () => logged.delete(reportableError);
    }
    const route = options.requestInfo?.path ?? options.errorContext?.routePath ?? "<unknown>";
    // A first prerender attempt that may be discarded holds its logs back.
    logOrDeferRenderError(
      reportableError,
      () =>
        logPrerenderPageError(route, properError, {
          // A `dynamic = "error"` page's request API read: Next.js's
          // StaticGenBailoutError, a framework signal printed without its stack.
          staticGenBailout: isStaticGenerationAccessError(reportableError),
        }),
      release,
    );
  };
  return (error) => {
    const nodeEnv = options.nodeEnv ?? process.env.NODE_ENV;
    const isPrerender = process.env.VINEXT_PRERENDER === "1";
    const reportableError = getReportableRscError(error);

    // Ported from Next.js: packages/next/src/server/app-render/create-error-handler.tsx
    // A thrown string is only hashed: not reported and not logged.
    if (typeof reportableError === "string") {
      notePrerenderAttemptRenderError();
      if (isPrerender) logPrerenderError(reportableError, getProperError(reportableError));
      return hasDigest(error) ? String(error.digest) : errorDigest(reportableError);
    }

    // Expected response/HMR cancellations are not render failures, including
    // originals wrapped by production error sanitization.
    if (isAppRenderAbortError(error) || isAppRenderAbortError(reportableError)) {
      return undefined;
    }

    // Well-known control-flow signals (redirect / notFound / bailout-to-CSR /
    // dynamic-server) carry a recognized digest and are not real failures:
    // return the digest and skip reporting, exactly like Next.js. A digest on
    // its own is NOT a signal — those errors fall through to reporting below.
    const wellKnownDigest =
      getDigestForWellKnownError(error) ?? getDigestForWellKnownError(reportableError);
    if (wellKnownDigest !== undefined) {
      // A malformed navigation digest still fails the render, as the RSC
      // error tracker classifies it.
      if (isRscRender && isNavigationSignalError(error) && !isValidNavigationSignalError(error)) {
        notePrerenderAttemptRenderError();
        deferPrerenderAttemptDebugError(reportableError);
      }
      return wellKnownDigest;
    }
    // React's large-document diagnostic is a warning, not a render failure.
    if (!isReactLargeShellError(reportableError)) notePrerenderAttemptRenderError();

    if (error instanceof Error && isClientSerializationError(error, nodeEnv)) {
      console.error(
        "[vinext] RSC serialization error: a non-plain object was passed from a Server Component to a Client Component.\n" +
          "\n" +
          "Common causes:\n" +
          "  * Passing a module namespace (import * as X) directly as a prop.\n" +
          "    Unlike Next.js (webpack), Vite produces real ESM module namespace objects\n" +
          "    which are not serializable. Fix: pass individual values instead,\n" +
          "    e.g. <Comp value={module.value} />\n" +
          "  * Passing a class instance (new Foo()) as a prop.\n" +
          "    Fix: convert to a plain object, e.g. { id: foo.id, name: foo.name }\n" +
          "  * Passing a Date, Map, or Set. Use .toISOString(), [...map.entries()], etc.\n" +
          "  * Passing Object.create(null). Use { ...obj } to restore a prototype.\n" +
          "\n" +
          "Original error:",
        error.message,
      );
      return undefined;
    }

    // Like Next.js, report a thrown value that is not an Error as one, carrying
    // the digest the client receives. A non-signal error that already carries
    // a digest keeps it as-is rather than being re-hashed.
    const thrownHasDigest = hasDigest(error);
    const properError: DigestError = getProperError(reportableError);
    const digest = thrownHasDigest
      ? String(error.digest)
      : errorDigest(properError.message + (properError.stack || ""));
    if (
      !hasDigest(properError) &&
      (properError !== reportableError || options.attachDigest !== false)
    ) {
      const attachDigest = () => {
        if (hasDigest(properError)) return;
        try {
          Object.assign(properError, { digest });
        } catch {
          // Digest attachment is best-effort. User code can throw frozen or
          // otherwise non-extensible Error instances, and the onError handler
          // must not replace the original failure with a mutation TypeError.
        }
      };
      // The thrown error itself is left as it was while a prerender attempt
      // that may be discarded runs, as concurrent renders can share it.
      // Next.js's prospective render attaches no digest to a thrown error.
      if (properError === reportableError) runWhenPrerenderAttemptKept(attachDigest);
      else attachDigest();
    }
    // Like Next.js's formatServerError, before Flight serializes the error, so
    // the browser's error boundary and dev overlay get the actionable message.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/create-error-handler.tsx
    if (nodeEnv !== "production") rewriteClientHookError(properError);
    const { errorContext, requestInfo } = options;
    if (requestInfo && errorContext) {
      runWhenPrerenderAttemptKept(() =>
        options.reportRequestError(properError, requestInfo, errorContext),
      );
    }

    if (isPrerender) {
      logPrerenderError(reportableError, properError);
    } else if (
      // A sanitized error was reported where it was sanitized.
      !(reportableError !== error && thrownHasDigest) &&
      !wasLogged(reportableError)
    ) {
      // Like Next.js, log in production too: without an onRequestError hook,
      // reportRequestError is a no-op and the failure would leave no trace.
      logOrDeferRenderError(
        reportableError,
        () => logRequestError("[vinext] Server render error:", properError),
        () => {
          if (typeof reportableError === "object" && reportableError !== null) {
            loggedErrors.delete(reportableError);
          }
        },
      );
    }

    return digest;
  };
}
