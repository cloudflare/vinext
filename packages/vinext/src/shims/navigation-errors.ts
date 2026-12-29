/**
 * Server-safe navigation control-flow errors and predicates.
 *
 * This module intentionally has no React or browser-runtime dependencies so
 * RSC, SSR, and the public next/navigation shim can share one implementation.
 */

import { parseRedirectDigest } from "../utils/redirect-digest.js";

export const HTTP_ERROR_FALLBACK_ERROR_CODE = "NEXT_HTTP_ERROR_FALLBACK";

export function isHTTPAccessFallbackError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("digest" in error)) return false;
  const digest = String((error as { digest: unknown }).digest);
  return digest === "NEXT_NOT_FOUND" || digest.startsWith(`${HTTP_ERROR_FALLBACK_ERROR_CODE};`);
}

export function getAccessFallbackHTTPStatus(error: unknown): number {
  if (error && typeof error === "object" && "digest" in error) {
    const digest = String((error as { digest: unknown }).digest);
    if (digest === "NEXT_NOT_FOUND") return 404;
    if (digest.startsWith(`${HTTP_ERROR_FALLBACK_ERROR_CODE};`)) {
      return Number.parseInt(digest.split(";")[1], 10);
    }
  }
  return 404;
}

export enum RedirectType {
  push = "push",
  replace = "replace",
}

// Set on the errors the navigation functions below throw. React decodes an
// RSC render's error into a new Error that carries only its digest, so an
// error with this marker was thrown in the render that caught it.
const THROWN_NAVIGATION_ERROR_MARKER = Symbol.for("vinext.navigationError.thrown");

class VinextNavigationError extends Error {
  readonly digest: string;
  readonly [THROWN_NAVIGATION_ERROR_MARKER] = true;

  constructor(message: string, digest: string) {
    super(message);
    this.digest = digest;
  }
}

/**
 * Whether `error` was thrown by redirect(), notFound() or another navigation
 * function in the render that caught it, rather than decoded from an RSC
 * render's digest.
 */
export function isThrownNavigationError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    Reflect.get(error, THROWN_NAVIGATION_ERROR_MARKER) === true
  );
}

// As in Next.js, a redirect error's message is exactly "NEXT_REDIRECT" and the
// URL is only in its digest: libraries compare the message to rethrow it.
const REDIRECT_ERROR_CODE = "NEXT_REDIRECT";

// The server registers this on globalThis (see internal/headers-state.ts), so
// this client-shared module needn't import the request state. It is absent in
// the browser, where Next.js's actionAsyncStorage has no store either.
const IS_SERVER_ACTION_SCOPE_KEY = Symbol.for("vinext.navigationErrors.isServerActionScope");

function isServerActionScope(): boolean {
  const resolver = Reflect.get(globalThis, IS_SERVER_ACTION_SCOPE_KEY) as
    | (() => boolean)
    | undefined;
  return resolver?.() === true;
}

/**
 * Builds Next.js's `NEXT_REDIRECT;<type>;<url>;<status>;` digest, with the URL
 * verbatim. Libraries that copy Next.js's isRedirectError read these five
 * parts, so the format must match exactly.
 *
 * Ported from Next.js: packages/next/src/client/components/redirect.ts
 * (getRedirectError, redirect, permanentRedirect). As there, an omitted type
 * is `push` inside a Server Action and `replace` elsewhere.
 */
function throwRedirectError(
  url: string,
  type: "replace" | "push" | RedirectType | undefined,
  statusCode: 307 | 308,
): never {
  const resolvedType = type ?? (isServerActionScope() ? RedirectType.push : RedirectType.replace);
  throw new VinextNavigationError(
    REDIRECT_ERROR_CODE,
    `${REDIRECT_ERROR_CODE};${resolvedType};${url};${statusCode};`,
  );
}

export function redirect(url: string, type?: "replace" | "push" | RedirectType): never {
  throwRedirectError(url, type, 307);
}

export function permanentRedirect(url: string, type?: "replace" | "push" | RedirectType): never {
  throwRedirectError(url, type, 308);
}

// As in Next.js, each HTTP access fallback error's message is its digest.
// Ported from Next.js: packages/next/src/client/components/not-found.ts,
// forbidden.ts and unauthorized.ts.
function throwHTTPAccessFallbackError(status: 401 | 403 | 404): never {
  const digest = `${HTTP_ERROR_FALLBACK_ERROR_CODE};${status}`;
  throw new VinextNavigationError(digest, digest);
}

export function notFound(): never {
  throwHTTPAccessFallbackError(404);
}

export function forbidden(): never {
  throwHTTPAccessFallbackError(403);
}

export function unauthorized(): never {
  throwHTTPAccessFallbackError(401);
}

type RedirectErrorShape = Error & { digest: string };

/**
 * A cheap prefix gate that also accepts older three-part redirect digests;
 * parseRedirectDigest is the authoritative validator.
 */
export function isRedirectError(error: unknown): error is RedirectErrorShape {
  return (
    !!error &&
    typeof error === "object" &&
    "digest" in error &&
    typeof error.digest === "string" &&
    error.digest.startsWith("NEXT_REDIRECT;")
  );
}

export function decodeRedirectError(
  digest: string,
): { url: string; type: "push" | "replace" } | null {
  const redirect = parseRedirectDigest(digest);
  if (!redirect) return null;
  return {
    url: redirect.url,
    type: redirect.type === "push" ? "push" : "replace",
  };
}

export function isNextRouterError(error: unknown): boolean {
  return isRedirectError(error) || isHTTPAccessFallbackError(error);
}

export const BAILOUT_TO_CSR_DIGEST = "BAILOUT_TO_CLIENT_SIDE_RENDERING";

export class BailoutToCSRError extends Error {
  readonly digest = BAILOUT_TO_CSR_DIGEST;
  readonly reason: string;

  constructor(reason: string) {
    super(`Bail out to client-side rendering: ${reason}`);
    this.reason = reason;
  }
}

export function isBailoutToCSRError(error: unknown): error is BailoutToCSRError {
  return (
    !!error &&
    typeof error === "object" &&
    "digest" in error &&
    (error as { digest: unknown }).digest === BAILOUT_TO_CSR_DIGEST
  );
}

const DYNAMIC_SERVER_USAGE_DIGEST = "DYNAMIC_SERVER_USAGE";

export class DynamicServerError extends Error {
  readonly digest = DYNAMIC_SERVER_USAGE_DIGEST;
  readonly description: string;

  constructor(description: string) {
    super(`Dynamic server usage: ${description}`);
    this.description = description;
  }
}

export function isDynamicServerError(error: unknown): error is DynamicServerError {
  return (
    !!error &&
    typeof error === "object" &&
    "digest" in error &&
    (error as { digest: unknown }).digest === DYNAMIC_SERVER_USAGE_DIGEST
  );
}

/**
 * Rethrow framework control-flow signals before user error handling consumes
 * them. This covers the categories vinext can currently produce.
 */
export function unstable_rethrow(error: unknown): void {
  if (isNextRouterError(error) || isBailoutToCSRError(error) || isDynamicServerError(error)) {
    throw error;
  }

  if (error instanceof Error && "cause" in error) {
    unstable_rethrow((error as Error & { cause: unknown }).cause);
  }
}
