/**
 * Extended fetch() with Next.js caching semantics.
 *
 * Patches `globalThis.fetch` during server rendering to support:
 *
 *   fetch(url, { next: { revalidate: 60, tags: ['posts'] } })
 *   fetch(url, { cache: 'force-cache' })
 *   fetch(url, { cache: 'no-store' })
 *
 * Cached responses are stored via the pluggable CacheHandler, so
 * revalidateTag() and revalidatePath() invalidate fetch-level caches.
 *
 * Usage (in server entry):
 *   import { withFetchCache, cleanupFetchCache } from './fetch-cache';
 *   const cleanup = withFetchCache();
 *   try { ... render ... } finally { cleanup(); }
 *
 * Or use the async helper:
 *   await runWithFetchCache(async () => { ... render ... });
 */

import { Buffer } from "node:buffer";

import {
  getDataCacheHandler,
  type CachedFetchValue,
  type CacheHandler,
  type CacheHandlerValue,
} from "./cache-handler.js";
import { encodeCacheTags } from "../utils/encode-cache-tag.js";
import { sha256Hex } from "../utils/hash.js";
import { traceAppFetch } from "../server/app-fetch-tracing.js";
import type { FrameworkSpan } from "../server/framework-tracer.js";
import {
  fallbackFetchCacheState as _fallbackState,
  fetchCacheAls as _als,
  getFetchCacheState as _getState,
  resetFallbackFetchCacheState as _resetFallbackState,
  type FetchCacheMode,
  type BufferedFetchResponse,
  type FetchDedupeEntry,
} from "./fetch-cache-state.js";
import {
  getHeadersContext,
  isDraftModeEnabled,
  isInsideAnyCacheScope,
  markDynamicUsage,
} from "./headers.js";
import {
  _hasPendingRevalidatedTag,
  _isOnDemandRevalidate,
  _setRequestScopedCacheLife,
  shouldRefreshStaleFetchFirst,
} from "./cache-request-state.js";
import { getRequestExecutionContext } from "./request-context.js";
import {
  getPrerenderStaticShellRender,
  isInPrerenderStaticShellRender,
  makePrerenderStaticShellHangingPromise,
  type PrerenderStaticShellRender,
  runForPrerenderStaticShellCaller,
  suspendForPrerenderStaticShell,
  suspendForPrerenderStaticShellOnCallerRead,
  trackPrerenderStaticShellTask,
} from "./prerender-static-shell.js";
import { trackPromiseUse } from "./internal/track-promise-use.js";
import {
  getRequestContext,
  isInsideUnifiedScope,
  runWithUnifiedStateMutation,
} from "./unified-request-context.js";

export {
  addCollectedRequestTags,
  getCurrentFetchSoftTags,
  runWithDetachedFetchObservations,
} from "./fetch-cache-state.js";
export type { FetchCacheMode, FetchCacheState } from "./fetch-cache-state.js";

// ---------------------------------------------------------------------------
// Cache key generation
// ---------------------------------------------------------------------------

/**
 * Headers excluded from the cache key. These are W3C trace context headers
 * that can break request caching and deduplication.
 * All other headers ARE included in the cache key, matching Next.js behavior.
 */
const HEADER_BLOCKLIST = ["traceparent", "tracestate"];

// Cache key version — bump when changing the key format to bust stale entries
const CACHE_KEY_PREFIX = "v8";
const MAX_CACHE_KEY_BODY_BYTES = 1024 * 1024; // 1 MiB

// "Cache indefinitely" duration — mirrors upstream's CACHE_ONE_YEAR_SECONDS.
const ONE_YEAR_SECONDS = 31536000;

class BodyTooLargeForCacheKeyError extends Error {
  constructor() {
    super("Fetch body too large for cache key generation");
  }
}

class SkipCacheKeyGenerationError extends Error {
  constructor() {
    super("Fetch body could not be serialized for cache key generation");
  }
}

/**
 * Extended RequestInit that carries vinext-internal fields alongside standard fetch options.
 * - `_ogBody`: the original (unconsumed) body, stashed after stream tee so the real fetch
 *   can still send it after the body was consumed for cache-key generation.
 * - `next`: Next.js-specific fetch options (revalidate, tags, etc.).
 */
type ExtendedRequestInit = RequestInit & {
  _ogBody?: BodyInit;
  next?: unknown;
};

/**
 * Collect all headers from the request, excluding the blocklist.
 * RequestInit headers replace a Request input's headers rather than merging
 * with them, matching the Request constructor's normalization behavior.
 */
function collectHeaders(input: string | URL | Request, init?: RequestInit): Record<string, string> {
  const headers = getEffectiveRequestHeaders(input, init);
  const collected = Object.fromEntries(headers.entries());

  // Remove blocklisted headers
  for (const blocked of HEADER_BLOCKLIST) {
    delete collected[blocked];
  }

  return collected;
}

function getEffectiveRequestHeaders(input: string | URL | Request, init?: RequestInit): Headers {
  return init?.headers !== undefined
    ? new Headers(init.headers)
    : input instanceof Request
      ? input.headers
      : new Headers();
}

/**
 * Check whether a fetch request carries any per-user auth headers.
 * Used for the safety bypass (skip caching when auth headers are present
 * without an explicit cache opt-in).
 */
const AUTH_HEADERS = ["authorization", "cookie", "x-api-key"];

function hasAuthHeaders(input: string | URL | Request, init?: RequestInit): boolean {
  const headers = collectHeaders(input, init);
  return AUTH_HEADERS.some((name) => name in headers);
}

/**
 * Workers' `cf.resolveOverride` sends the request to a different origin
 * without changing the URL or headers, so it must be part of the fetch cache
 * and dedupe keys. Other `cf` properties only tune Cloudflare's edge cache or
 * optimize the same resource, so they stay out of the keys. Next.js has no
 * equivalent because it never runs on Workers.
 */
function getResolveOverride(input: string | URL | Request, init: RequestInit | undefined): unknown {
  // A RequestInit `cf` replaces a Request input's, like the Request constructor.
  const initCf = (init as { cf?: { resolveOverride?: unknown } } | undefined)?.cf;
  const cf =
    initCf !== undefined
      ? initCf
      : input instanceof Request
        ? (input as { cf?: { resolveOverride?: unknown } }).cf
        : undefined;
  return cf?.resolveOverride ?? null;
}

const BYTE_HEX = Array.from({ length: 256 }, (_, value) => value.toString(16).padStart(2, "0"));

function encodeBodyBytes(bytes: Uint8Array): string {
  let encoded = "bytes:";
  for (const byte of bytes) {
    encoded += BYTE_HEX[byte];
  }
  return encoded;
}

function concatBodyBytes(chunks: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const length = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function serializeFormData(
  formData: FormData,
  pushBodyChunk: (chunk: string, byteLength?: number) => void,
  getTotalBodyBytes: () => number,
): Promise<void> {
  const encoder = new TextEncoder();
  for (const [key, val] of formData.entries()) {
    if (typeof val === "string") {
      pushBodyChunk(JSON.stringify([key, { kind: "string", value: val }]));
      continue;
    }
    // Reject obviously oversized metadata before JSON escaping can amplify an
    // attacker-controlled field name, filename, or media type.
    const metadataLowerBound =
      encoder.encode(key).byteLength +
      encoder.encode(val.name).byteLength +
      encoder.encode(val.type).byteLength;
    if (getTotalBodyBytes() + val.size + metadataLowerBound > MAX_CACHE_KEY_BODY_BYTES) {
      throw new BodyTooLargeForCacheKeyError();
    }

    const metadata = JSON.stringify([
      key,
      {
        kind: "file",
        name: val.name,
        type: val.type,
        value: "bytes:",
      },
    ]);
    const metadataByteLength = encoder.encode(metadata).byteLength;
    if (getTotalBodyBytes() + val.size + metadataByteLength > MAX_CACHE_KEY_BODY_BYTES) {
      throw new BodyTooLargeForCacheKeyError();
    }

    const bytes = new Uint8Array(await val.arrayBuffer());
    pushBodyChunk(
      JSON.stringify([
        key,
        {
          kind: "file",
          name: val.name,
          type: val.type,
          value: encodeBodyBytes(bytes),
        },
      ]),
      bytes.byteLength + metadataByteLength,
    );
  }
}

type ParsedFormContentType = "multipart/form-data" | "application/x-www-form-urlencoded";

function getParsedFormContentType(
  contentType: string | undefined,
): ParsedFormContentType | undefined {
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase();
  if (mediaType === "multipart/form-data" || mediaType === "application/x-www-form-urlencoded") {
    return mediaType;
  }
  return undefined;
}

function stripMultipartBoundary(contentType: string): string {
  const [type, ...params] = contentType.split(";");
  const keptParams = params
    .map((param) => param.trim())
    .filter(Boolean)
    .filter((param) => !/^boundary\s*=/i.test(param));
  const normalizedType = type.trim().toLowerCase();
  return keptParams.length > 0 ? `${normalizedType}; ${keptParams.join("; ")}` : normalizedType;
}

type SerializedBodyResult = {
  bodyChunks: string[];
  canonicalizedContentType?: string;
  defaultContentType?: string;
  bodyMetadata?: string;
};

const NORMALIZED_FETCH_METHODS = new Set(["DELETE", "GET", "HEAD", "OPTIONS", "POST", "PUT"]);

function normalizeFetchMethod(method: string): string {
  const upperMethod = method.toUpperCase();
  return NORMALIZED_FETCH_METHODS.has(upperMethod) ? upperMethod : method;
}

// A view's own properties can shadow `buffer`, `byteOffset` and `byteLength`,
// but runtimes send the bytes its internal slots cover. These intrinsic getters
// read those slots.
function getIntrinsic<T>(prototype: object, key: PropertyKey): (target: unknown) => T {
  // The getter is deliberately invoked with Reflect.apply on the target.
  // oxlint-disable-next-line typescript/unbound-method
  const getter = Object.getOwnPropertyDescriptor(prototype, key)?.get;
  if (!getter) throw new Error(`Missing intrinsic getter: ${String(key)}`);
  return (target) => Reflect.apply(getter, target, []) as T;
}
const typedArrayPrototype: object = Object.getPrototypeOf(Uint8Array.prototype);
// Undefined for anything that isn't a typed array, rather than throwing.
const getTypedArrayTag = getIntrinsic<string | undefined>(typedArrayPrototype, Symbol.toStringTag);
const getTypedArrayBuffer = getIntrinsic<ArrayBufferLike>(typedArrayPrototype, "buffer");
const getTypedArrayByteOffset = getIntrinsic<number>(typedArrayPrototype, "byteOffset");
const getTypedArrayByteLength = getIntrinsic<number>(typedArrayPrototype, "byteLength");
const getDataViewBuffer = getIntrinsic<ArrayBufferLike>(DataView.prototype, "buffer");
const getDataViewByteOffset = getIntrinsic<number>(DataView.prototype, "byteOffset");
const getDataViewByteLength = getIntrinsic<number>(DataView.prototype, "byteLength");
const getArrayBufferByteLength = getIntrinsic<number>(ArrayBuffer.prototype, "byteLength");

function isArrayBuffer(value: unknown): value is ArrayBuffer {
  if (!(value instanceof ArrayBuffer)) return false;
  try {
    getArrayBufferByteLength(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * The bytes sent for a binary body chunk: the bytes an ArrayBuffer holds, or
 * those a typed array or DataView covers. Undefined for any other chunk.
 */
function getBinaryChunkBytes(value: unknown): Uint8Array | undefined {
  if (ArrayBuffer.isView(value)) {
    if (getTypedArrayTag(value) !== undefined) {
      return new Uint8Array(
        getTypedArrayBuffer(value),
        getTypedArrayByteOffset(value),
        getTypedArrayByteLength(value),
      );
    }
    return new Uint8Array(
      getDataViewBuffer(value),
      getDataViewByteOffset(value),
      getDataViewByteLength(value),
    );
  }
  if (isArrayBuffer(value)) return new Uint8Array(value);
  return undefined;
}

async function readRequestBodyChunksWithinLimit(
  request: Request,
  effectiveHeaders: Headers,
): Promise<{
  chunks: Uint8Array[];
  contentType: string | undefined;
}> {
  const contentLengthHeader = effectiveHeaders.get("content-length");
  if (contentLengthHeader) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_CACHE_KEY_BODY_BYTES) {
      throw new BodyTooLargeForCacheKeyError();
    }
  }

  const requestClone = request.clone();
  const contentType = effectiveHeaders.get("content-type") ?? undefined;
  const reader = requestClone.body?.getReader();
  if (!reader) {
    return { chunks: [], contentType };
  }

  const chunks: Uint8Array[] = [];
  let totalBodyBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // A runtime may pass other chunk types through (Workers does for
      // iterable bodies). Binary chunks are keyed by their bytes, and others
      // are not keyed.
      const bytes = getBinaryChunkBytes(value);
      if (!bytes) throw new SkipCacheKeyGenerationError();

      totalBodyBytes += bytes.byteLength;
      if (totalBodyBytes > MAX_CACHE_KEY_BODY_BYTES) {
        throw new BodyTooLargeForCacheKeyError();
      }

      chunks.push(bytes);
    }
  } catch (err) {
    void reader.cancel().catch(() => {});
    throw err;
  }

  return { chunks, contentType };
}

// Requests the patched fetch builds for bodies serializeBody doesn't key. They
// are never FormData, so their bytes are keyed as sent, without form parsing.
const builtBodyRequests = new WeakSet<Request>();

/**
 * Whether serializeBody keys this init body type itself. Only genuine
 * instances count, so an array (which has keys()) or a Response (which has
 * arrayBuffer()) is sent however the runtime sends it.
 */
function isKeyableInitBody(body: BodyInit): boolean {
  return (
    typeof body === "string" ||
    body instanceof ArrayBuffer ||
    ArrayBuffer.isView(body) ||
    body instanceof URLSearchParams ||
    body instanceof ReadableStream ||
    body instanceof FormData ||
    body instanceof Blob
  );
}

/**
 * Copy a cacheable fetch's request when fetch is called, as fetch itself does.
 * Its cache key is built, and it is sent, only after awaits. A URL, headers,
 * body or `cf` the caller changes in the meantime must reach neither: the
 * request would be sent with values its key doesn't hold, and its response
 * cached for the values the key does hold. A stream body is read after the
 * call, as fetch reads it, and sent as the bytes its key is built from.
 */
function snapshotFetchRequest(
  input: string | URL | Request,
  init: RequestInit | undefined,
): { input: string | URL | Request; init: RequestInit } {
  const snapshotInit: RequestInit & { cf?: unknown } = { ...init };
  // A Request's URL and method can't change, but its headers and `cf` can, so
  // they're copied onto init. Its body is sent as the bytes it's keyed by.
  // RequestInit headers and `cf` replace a Request input's, like the Request
  // constructor.
  const headers =
    snapshotInit.headers !== undefined
      ? snapshotInit.headers
      : input instanceof Request
        ? input.headers
        : undefined;
  if (headers !== undefined) {
    snapshotInit.headers = new Headers(headers);
  }
  const cf =
    snapshotInit.cf !== undefined
      ? snapshotInit.cf
      : input instanceof Request
        ? (input as { cf?: unknown }).cf
        : undefined;
  if (cf !== null && typeof cf === "object") {
    snapshotInit.cf = snapshotCf(cf);
  }
  if (snapshotInit.body !== undefined && snapshotInit.body !== null) {
    snapshotInit.body = snapshotBody(snapshotInit.body);
  }
  return {
    // fetch reads a URL input as a string when it is called.
    input: input instanceof Request ? input : String(input),
    init: snapshotInit,
  };
}

// `cf` options are plain data, some of them nested (`image`, `cacheTags`).
// Workers copies them as JSON when fetch is called, which drops values JSON
// can't hold, like functions.
function snapshotCf(cf: object): object {
  try {
    const copy: unknown = JSON.parse(JSON.stringify(cf));
    return copy !== null && typeof copy === "object" ? copy : cf;
  } catch {
    // Options JSON can't hold, like a cycle, are left for the runtime to reject.
    return cf;
  }
}

function snapshotBody(body: BodyInit): BodyInit {
  const bytes = getBinaryChunkBytes(body);
  if (bytes) return bytes.slice();
  if (body instanceof URLSearchParams) return new URLSearchParams(body);
  if (body instanceof FormData) {
    const formData = new FormData();
    for (const [name, value] of body) {
      formData.append(name, typeof value === "string" ? value : snapshotBlob(value));
    }
    return formData;
  }
  if (body instanceof Blob) return snapshotBlob(body);
  // Strings can't change. A stream can't be read synchronously, so, as in
  // fetch, its chunks are read after the call. They're sent as the bytes
  // they're keyed by, as is any other body, which is built into a Request.
  return body;
}

// A Blob's bytes can't change, but the properties and methods it's keyed and
// sent through can be redefined on it. A new Blob copies its bytes.
function snapshotBlob(blob: Blob): Blob {
  if (blob instanceof File) {
    return new File([blob], blob.name, { type: blob.type, lastModified: blob.lastModified });
  }
  return new Blob([blob], { type: blob.type });
}

/**
 * Serialize request body into string chunks for cache key inclusion.
 * Handles all body types: string, Uint8Array, ReadableStream, FormData, Blob,
 * and Request object bodies.
 * Returns the serialized body chunks and optionally stashes the original body
 * on init as `_ogBody` so it can still be used after stream consumption.
 */
async function serializeBody(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<SerializedBodyResult> {
  const hasInitBody = init?.body !== undefined && init.body !== null;
  if (!hasInitBody && !(input instanceof Request && input.body)) {
    return { bodyChunks: [] };
  }

  const bodyChunks: string[] = [];
  const encoder = new TextEncoder();
  let totalBodyBytes = 0;
  let canonicalizedContentType: string | undefined;
  let defaultContentType: string | undefined;
  let bodyMetadata: string | undefined = "body-present";
  const hasEffectiveContentType = getEffectiveRequestHeaders(input, init).has("content-type");

  const pushBodyChunk = (chunk: string, byteLength = encoder.encode(chunk).byteLength): void => {
    totalBodyBytes += byteLength;
    if (totalBodyBytes > MAX_CACHE_KEY_BODY_BYTES) {
      throw new BodyTooLargeForCacheKeyError();
    }
    bodyChunks.push(chunk);
  };
  const pushBodyBytes = (bytes: Uint8Array): void => {
    pushBodyChunk(encodeBodyBytes(bytes), bytes.byteLength);
  };
  const getTotalBodyBytes = (): number => totalBodyBytes;

  const directBodyBytes = getBinaryChunkBytes(init?.body);
  if (init?.body && directBodyBytes) {
    const bytes = directBodyBytes;
    if (bytes.byteLength > MAX_CACHE_KEY_BODY_BYTES) {
      throw new BodyTooLargeForCacheKeyError();
    }
    pushBodyBytes(bytes);
    (init as ExtendedRequestInit)._ogBody = init.body;
  } else if (init?.body && typeof (init.body as { getReader?: unknown }).getReader === "function") {
    // ReadableStream
    const readableBody = init.body as ReadableStream<unknown>;
    const [bodyForHashing, bodyForFetch] = readableBody.tee();
    (init as ExtendedRequestInit)._ogBody = bodyForFetch;
    const reader = bodyForHashing.getReader();
    const chunks: Uint8Array[] = [];

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        // Workers also sends the bytes of ArrayBuffer and other typed array
        // chunks, so those are keyed by their bytes. Other chunks are not keyed.
        const bytes =
          typeof value === "string" ? encoder.encode(value) : getBinaryChunkBytes(value);
        if (!bytes) throw new SkipCacheKeyGenerationError();
        totalBodyBytes += bytes.byteLength;
        if (totalBodyBytes > MAX_CACHE_KEY_BODY_BYTES) {
          throw new BodyTooLargeForCacheKeyError();
        }
        chunks.push(bytes);
      }
      const bytes = concatBodyBytes(chunks);
      bodyChunks.push(encodeBodyBytes(bytes));
      // Send the bytes the key was built from, as Next.js does, rather than
      // chunks the caller could still change.
      (init as ExtendedRequestInit)._ogBody = bytes;
      void bodyForFetch.cancel().catch(() => {});
    } catch (err) {
      // Do not await cancellation of one tee branch: it may not settle until
      // the fallback fetch starts consuming the other branch.
      void reader.cancel().catch(() => {});
      if (err instanceof BodyTooLargeForCacheKeyError) {
        throw err;
      }
      throw new SkipCacheKeyGenerationError();
    }
  } else if (init?.body instanceof URLSearchParams) {
    // URLSearchParams — .toString() gives a stable serialization
    (init as ExtendedRequestInit)._ogBody = init.body;
    pushBodyBytes(encoder.encode(init.body.toString()));
    if (!hasEffectiveContentType) {
      defaultContentType = "application/x-www-form-urlencoded;charset=UTF-8";
    }
  } else if (init?.body && typeof (init.body as { keys?: unknown }).keys === "function") {
    // FormData
    const formData = init.body as FormData;
    (init as ExtendedRequestInit)._ogBody = init.body;
    await serializeFormData(formData, pushBodyChunk, getTotalBodyBytes);
    // The generated boundary is transport-specific and the serialized form
    // entries already distinguish bodies, so keep only the stable media type.
    if (!hasEffectiveContentType) {
      defaultContentType = "multipart/form-data";
      bodyMetadata = "body-present;valid-multipart-boundary";
    }
  } else if (
    init?.body &&
    typeof (init.body as { arrayBuffer?: unknown }).arrayBuffer === "function"
  ) {
    // Blob
    const blob = init.body as Blob;
    if (blob.size > MAX_CACHE_KEY_BODY_BYTES) {
      throw new BodyTooLargeForCacheKeyError();
    }
    const arrayBuffer = await blob.arrayBuffer();
    pushBodyBytes(new Uint8Array(arrayBuffer));
    (init as ExtendedRequestInit)._ogBody = new Blob([arrayBuffer], { type: blob.type });
    if (!hasEffectiveContentType) {
      defaultContentType = blob.type || undefined;
    }
  } else if (typeof init?.body === "string") {
    // String length is always <= UTF-8 byte length, so this is a
    // cheap lower-bound check that avoids encoder.encode() for huge strings.
    if (init.body.length > MAX_CACHE_KEY_BODY_BYTES) {
      throw new BodyTooLargeForCacheKeyError();
    }
    pushBodyBytes(encoder.encode(init.body));
    (init as ExtendedRequestInit)._ogBody = init.body;
    if (!hasEffectiveContentType) {
      defaultContentType = "text/plain;charset=UTF-8";
    }
  } else if (input instanceof Request && input.body) {
    let chunks: Uint8Array[];
    let contentType: string | undefined;
    try {
      ({ chunks, contentType } = await readRequestBodyChunksWithinLimit(
        input,
        getEffectiveRequestHeaders(input, init),
      ));
    } catch (err) {
      if (err instanceof BodyTooLargeForCacheKeyError) {
        throw err;
      }
      throw new SkipCacheKeyGenerationError();
    }
    // Send the bytes the key is built from rather than the Request's own body,
    // whose chunks the caller could still change.
    if (init) {
      (init as ExtendedRequestInit)._ogBody = concatBodyBytes(chunks);
    }
    const formContentType = builtBodyRequests.has(input)
      ? undefined
      : getParsedFormContentType(contentType);

    if (formContentType) {
      try {
        const boundedRequest = new Request(input.url, {
          method: input.method,
          headers: contentType ? { "content-type": contentType } : undefined,
          body: new Blob(chunks as Uint8Array<ArrayBuffer>[]),
        });
        const formData = await boundedRequest.formData();
        await serializeFormData(formData, pushBodyChunk, getTotalBodyBytes);
        canonicalizedContentType =
          formContentType === "multipart/form-data" && contentType
            ? stripMultipartBoundary(contentType)
            : undefined;
        bodyMetadata =
          formContentType === "multipart/form-data"
            ? "body-present;valid-multipart-boundary"
            : "body-present";
        return { bodyChunks, canonicalizedContentType, bodyMetadata };
      } catch (err) {
        if (err instanceof BodyTooLargeForCacheKeyError) {
          throw err;
        }
        throw new SkipCacheKeyGenerationError();
      }
    }

    pushBodyBytes(concatBodyBytes(chunks));
  }

  return { bodyChunks, canonicalizedContentType, defaultContentType, bodyMetadata };
}

/**
 * Generate a deterministic cache key from a fetch request.
 *
 * Matches Next.js behavior: the key is a SHA-256 hash of a JSON array
 * containing URL, method, all headers (minus blocklist), all RequestInit
 * options, and the serialized body.
 */
async function buildFetchCacheKey(
  input: string | URL | Request,
  init?: RequestInit & { next?: NextFetchOptions },
): Promise<string> {
  let url: string;
  const inputRequest = input instanceof Request ? input : undefined;

  if (typeof input === "string") {
    url = new Request(input).url;
  } else if (input instanceof URL) {
    url = new Request(input).url;
  } else {
    url = input.url;
  }

  const method = normalizeFetchMethod(init?.method ?? inputRequest?.method ?? "GET");

  const headers = collectHeaders(input, init);
  const { bodyChunks, canonicalizedContentType, defaultContentType, bodyMetadata } =
    await serializeBody(input, init);
  if (canonicalizedContentType) {
    headers["content-type"] = canonicalizedContentType;
  } else if (defaultContentType && headers["content-type"] === undefined) {
    headers["content-type"] = defaultContentType;
  }

  const cacheString = JSON.stringify([
    CACHE_KEY_PREFIX,
    url,
    method,
    headers,
    init?.mode ?? inputRequest?.mode ?? "cors",
    init?.redirect ?? inputRequest?.redirect ?? "follow",
    init?.credentials ?? inputRequest?.credentials ?? "same-origin",
    init?.referrer ?? inputRequest?.referrer ?? "about:client",
    init?.referrerPolicy ?? inputRequest?.referrerPolicy ?? "",
    init?.integrity ?? inputRequest?.integrity ?? "",
    init?.cache ?? inputRequest?.cache ?? "default",
    bodyChunks,
    bodyMetadata,
    getResolveOverride(input, init),
  ]);

  return sha256Hex(cacheString);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type NextFetchOptions = {
  revalidate?: number | false;
  tags?: string[];
};

type InternalNextFetchOptions = NextFetchOptions & { internal?: boolean };

// Extend the standard RequestInit to include `next`
declare global {
  // oxlint-disable-next-line typescript/consistent-type-definitions
  interface RequestInit {
    next?: NextFetchOptions;
  }
}

// ---------------------------------------------------------------------------
// Background revalidation dedup — one in-flight refetch per cache key.
// Uses Symbol.for() on globalThis so the map is shared across Vite's
// separate RSC and SSR module instances.
// ---------------------------------------------------------------------------

const _PENDING_KEY = Symbol.for("vinext.fetchCache.pendingRefetches");
const _gPending = globalThis as unknown as Record<PropertyKey, unknown>;
const pendingRefetches = (_gPending[_PENDING_KEY] ??= new Map<string, Promise<void>>()) as Map<
  string,
  Promise<void>
>;

// Maximum time a dedup entry can live before being force-cleaned.
// Guards against hung upstream fetches that never settle, which would
// permanently suppress background refetches for that cache key.
const DEDUP_TIMEOUT_MS = 60_000;

/** @internal Reset dedup state — exposed for test isolation only. */
export function _resetPendingRefetches(): void {
  pendingRefetches.clear();
}

// ---------------------------------------------------------------------------
// Patching
// ---------------------------------------------------------------------------

// Capture the real (unpatched) fetch once, shared across Vite's
// multi-environment module instances via Symbol.for().
const _ORIG_FETCH_KEY = Symbol.for("vinext.fetchCache.originalFetch");
const _gFetch = globalThis as unknown as Record<PropertyKey, unknown>;
const originalFetch: typeof globalThis.fetch = (_gFetch[_ORIG_FETCH_KEY] ??=
  globalThis.fetch) as typeof globalThis.fetch;

// workerd's fetch() and Request reject every `cache` mode except "no-store"
// and "no-cache" with `TypeError: Unsupported cache mode`, but a Next.js app
// passes "force-cache" (and others) to steer the data cache. Next.js deletes
// `init.cache` on the edge runtime for the same reason ("Cloudflare Workers
// will throw an error", server/lib/patch-fetch.ts). The modes workerd supports
// are kept, so the platform still applies them.
// https://developers.cloudflare.com/workers/runtime-apis/request/#the-cache-property
// `WebSocketPair` identifies workerd under any compatibility flags, and is
// absent when a Worker build runs on Node through `vinext start`.
const isWorkerdRuntime = "WebSocketPair" in globalThis;

function toRuntimeFetchInit(init: RequestInit | undefined): RequestInit | undefined {
  if (
    !isWorkerdRuntime ||
    init?.cache === undefined ||
    init.cache === "no-store" ||
    init.cache === "no-cache"
  ) {
    return init;
  }
  const { cache: _cache, ...rest } = init;
  return rest;
}

const _noop = (): void => {};

let _responseBodyRegistry: FinalizationRegistry<WeakRef<ReadableStream<Uint8Array>>> | undefined;

if (globalThis.FinalizationRegistry) {
  _responseBodyRegistry = new FinalizationRegistry((weakRef) => {
    const stream = weakRef.deref();
    if (stream && !stream.locked) {
      void stream.cancel("Response object has been garbage collected").then(_noop, _noop);
    }
  });
}

function getFetchObservationUrl(input: string | URL | Request): string {
  return typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
}

function addDynamicFetchObservation(input: string | URL | Request): void {
  _getState().dynamicFetchUrls.add(getFetchObservationUrl(input));
}

function recordDynamicFetchObservation(input: string | URL | Request): void {
  if (isInsideAnyCacheScope()) return;
  addDynamicFetchObservation(input);
}

/**
 * The fetch call whose synchronous part is running, so a fetch with no cache
 * config is only recorded once the caller consumes its promise.
 */
let pendingUncachedFetch: PendingUncachedFetch | undefined;

function markNoCacheConfigFetch(
  input: string | URL | Request,
  hasNoExplicitCacheConfig: boolean,
): void {
  if (!hasNoExplicitCacheConfig || isInsideAnyCacheScope()) return;
  const url = getFetchObservationUrl(input);
  if (pendingUncachedFetch) {
    pendingUncachedFetch.url = url;
    return;
  }
  _getState().uncachedFetchUrls.add(url);
}

/**
 * A fetch with no cache config whose promise hasn't been consumed yet. Each
 * consumer records the URL into its own request's state, so a promise kept in
 * module scope and awaited by a later request counts in that request.
 */
type PendingUncachedFetch = { url?: string };

/**
 * A fetch promise that records its fetch, in the current request, whenever
 * it's awaited or chained with `then`. With cacheComponents, Next.js returns a
 * hanging promise for a fetch with no cache config in a prerender
 * (`makeDynamicHangingPromise` in server/lib/patch-fetch.ts): a page that never
 * waits on it still finishes its prerender and stays static. A `catch` or `finally` handler alone doesn't
 * make the render wait either, so those return a promise that carries the
 * tracking on and records once that promise is consumed, or once the handler
 * itself runs. `await` itself goes through `then`, so a detached `then`
 * handler still records. Derived promises are built by the native `then`
 * (the species is this class), so a handler that returns its own derived
 * promise still rejects with the native chaining-cycle TypeError.
 */
class ConsumptionTrackedPromise<T> extends Promise<T> {
  pending: PendingUncachedFetch | undefined;
  /**
   * The validating render that left this fetch unissued. Consuming it in that
   * render opens a hole; anywhere else it's a normal promise bound to that
   * render's lifetime, as Next.js's hanging promise is.
   */
  staticShellRender: PrerenderStaticShellRender | undefined;
  /**
   * Opens a hole the fetch's own code left in the validating render (an
   * explicit `no-store`) once the caller reads this promise: `then`, `catch`
   * or `finally`.
   */
  staticShellCallerRead: (() => void) | undefined;

  static track<T>(source: PromiseLike<T>, pending: PendingUncachedFetch): Promise<T> {
    const tracked = new ConsumptionTrackedPromise<T>((resolve, reject) => {
      source.then(resolve, reject);
    });
    tracked.pending = pending;
    return tracked;
  }

  /**
   * A fetch the static shell validation leaves unissued. It settles as
   * `hanging` does: pending while the render validates, rejected once the
   * render's request is done, like Next.js's `makeDynamicHangingPromise`.
   */
  static unissued<T>(
    hanging: Promise<T>,
    pending: PendingUncachedFetch,
    render: PrerenderStaticShellRender,
  ): Promise<T> {
    return carryPendingFetch(ConsumptionTrackedPromise.track(hanging, pending), pending, render);
  }

  // oxlint-disable-next-line unicorn/no-thenable -- a Promise subclass; await must reach this then
  override then<TResult1 = T, TResult2 = never>(
    onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    this.staticShellCallerRead?.();
    recordPendingFetch(this.pending);
    const pending = this.pending;
    if (this.staticShellRender && this.staticShellRender === getPrerenderStaticShellRender()) {
      // The build's static shell validation never issued this fetch: its
      // consumer in the same render suspends here, as on Next.js's hanging
      // promise. Another render, such as a concurrent prerender awaiting it
      // through module scope, waits for it to settle with its render.
      const hole = suspendForPrerenderStaticShell<T>("fetch()");
      if (hole) return hole.then(onfulfilled, onrejected);
    }
    // A derived promise, such as a memoized `fetch(url).then(r => r.json())`,
    // records again in whichever request awaits it later. One derived in
    // another render stays bound to the render that left the fetch unissued,
    // which still suspends on it.
    return carryPendingFetch(super.then(onfulfilled, onrejected), pending, this.staticShellRender);
  }

  // A detached handler still runs once the fetch settles, where Next.js's
  // hanging promise never runs it during a prerender. Whatever it changes can
  // reach the output, so the fetch counts as soon as the handler runs.
  override catch<TResult = never>(
    onrejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
  ): Promise<T | TResult> {
    this.staticShellCallerRead?.();
    const pending = this.pending;
    const result = super.then(
      undefined,
      typeof onrejected === "function"
        ? (reason: unknown) => {
            recordPendingFetch(pending);
            return onrejected(reason);
          }
        : onrejected,
    );
    return carryPendingFetch(result, pending, this.staticShellRender);
  }

  override finally(onfinally?: (() => void) | null): Promise<T> {
    this.staticShellCallerRead?.();
    const pending = this.pending;
    const run =
      typeof onfinally === "function"
        ? () => {
            recordPendingFetch(pending);
            return Promise.resolve(onfinally());
          }
        : undefined;
    const result = run
      ? super.then(
          (value) => run().then(() => value),
          (reason: unknown) =>
            run().then(() => {
              throw reason;
            }),
        )
      : super.then();
    return carryPendingFetch(result, pending, this.staticShellRender);
  }
}

/**
 * Carries the pending fetch onto a derived promise. A fetch the static shell
 * validation left unissued doesn't settle while the render validates, so a
 * promise derived through `catch()` or `finally()` opens the hole too when
 * it's consumed in that render. Once the render's request is done such a promise rejects,
 * and one nobody consumed rejects silently.
 */
function carryPendingFetch<T>(
  promise: Promise<T>,
  pending: PendingUncachedFetch | undefined,
  staticShellRender?: PrerenderStaticShellRender,
) {
  if (promise instanceof ConsumptionTrackedPromise) {
    if (pending) promise.pending = pending;
    if (staticShellRender) {
      promise.staticShellRender = staticShellRender;
      // The native `then`: consuming it here mustn't record the fetch or open a hole.
      void Promise.prototype.then.call(promise, undefined, () => {});
    }
  }
  return promise;
}

function recordPendingFetch(pending: PendingUncachedFetch | undefined): void {
  if (pending?.url === undefined) return;
  _getState().uncachedFetchUrls.add(pending.url);
}

function recordUncachedFetchWhenConsumed(run: () => Promise<Response>): Promise<Response> {
  const previous = pendingUncachedFetch;
  const pending: PendingUncachedFetch = {};
  pendingUncachedFetch = pending;
  let result: Promise<Response>;
  try {
    result = run();
  } finally {
    pendingUncachedFetch = previous;
  }
  if (pending.url === undefined) return result;
  return ConsumptionTrackedPromise.track(result, pending);
}

function recordAutoNoCacheFetchObservation(
  input: string | URL | Request,
  hasNoExplicitCacheConfig: boolean,
): void {
  if (isInsideAnyCacheScope()) return;
  addDynamicFetchObservation(input);
  markNoCacheConfigFetch(input, hasNoExplicitCacheConfig);
}

/**
 * Next.js leaves a fetch that resolves to revalidate 0 (`no-store`, `no-cache`,
 * `revalidate: 0`) hanging in a prerender. In the build's static shell
 * validation, the page's own such fetch suspends instead of running.
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/patch-fetch.ts
 */
function suspendUncachedPageFetch(): Promise<Response> | null {
  if (isInsideAnyCacheScope()) return null;
  // The fetch's own code returns the hole: it opens once the caller reads the
  // promise `fetch()` returned (see the fetch wrapper below).
  return suspendForPrerenderStaticShellOnCallerRead<Response>("fetch()");
}

function markUncachedFetchForPageOutput(input: string | URL | Request): void {
  if (isInsideAnyCacheScope()) return;
  addDynamicFetchObservation(input);
  // Next.js lowers the active prerender store to zero when an uncached fetch
  // makes the render dynamic. `force-static` is the exception: dynamic usage
  // is suppressed there, so later metadata-only fetches keep inheriting the
  // configured route interval.
  if (getHeadersContext()?.forceStatic !== true) {
    _getState().currentFetchRevalidate = 0;
  }
  markDynamicUsage();
}

function recordFiniteFetchRevalidate(revalidateSeconds: number): void {
  if (Number.isFinite(revalidateSeconds) && revalidateSeconds > 0) {
    _setRequestScopedCacheLife({ revalidate: revalidateSeconds });
  }
}

function lowerCurrentFetchRevalidate(revalidateSeconds: number): void {
  const state = _getState();
  if (state.currentFetchRevalidate === null || revalidateSeconds < state.currentFetchRevalidate) {
    state.currentFetchRevalidate = revalidateSeconds;
  }
}

async function buildFetchCacheValue(
  response: Response,
  tags: string[],
  revalidateSeconds: number,
  options?: { cloneForReturn?: boolean },
): Promise<CachedFetchValue | null> {
  if (response.status !== 200) return null;

  const responseForCache = options?.cloneForReturn === false ? response : response.clone();
  const body = Buffer.from(await responseForCache.arrayBuffer()).toString("base64");
  const headers: Record<string, string> = {};
  responseForCache.headers.forEach((v, k) => {
    if (k.toLowerCase() === "set-cookie") return;
    headers[k] = v;
  });

  return {
    kind: "FETCH",
    data: {
      headers,
      body,
      url: response.url,
      status: responseForCache.status,
    },
    tags,
    revalidate: revalidateSeconds,
  };
}

async function writeFetchCacheResponse(
  handler: CacheHandler,
  cacheKey: string,
  response: Response,
  tags: string[],
  revalidateSeconds: number,
  options?: { cloneForReturn?: boolean; staleEntry?: CacheHandlerValue },
): Promise<void> {
  const cacheValue = await buildFetchCacheValue(response, tags, revalidateSeconds, options);
  if (!cacheValue) return;

  await handler.set(cacheKey, cacheValue, {
    fetchCache: true,
    tags,
    revalidate: revalidateSeconds,
    // The stale entry this write refreshes, so a handler can tell a refresh from a write.
    ...(options?.staleEntry ? { staleEntry: options.staleEntry } : {}),
  });
}

async function lowerFetchCacheRevalidateIfNeeded(
  handler: CacheHandler,
  cacheKey: string,
  cachedValue: CachedFetchValue,
  tags: string[],
  revalidateSeconds: number,
): Promise<void> {
  if (
    !Number.isFinite(revalidateSeconds) ||
    revalidateSeconds <= 0 ||
    typeof cachedValue.revalidate !== "number" ||
    cachedValue.revalidate <= revalidateSeconds
  ) {
    return;
  }

  const mergedTags = Array.from(new Set([...(cachedValue.tags ?? []), ...tags]));
  const updatedValue: CachedFetchValue = {
    ...cachedValue,
    tags: mergedTags,
    revalidate: revalidateSeconds,
  };
  await handler.set(cacheKey, updatedValue, {
    fetchCache: true,
    tags: mergedTags,
    revalidate: revalidateSeconds,
  });
}

export function peekDynamicFetchObservations(): string[] {
  return [..._getState().dynamicFetchUrls].sort();
}

/**
 * Whether the render made a fetch with no explicit cache config outside a cache
 * scope. With cacheComponents, Next.js leaves such a fetch hanging in a
 * prerender (`hasNoExplicitCacheConfig` in server/lib/patch-fetch.ts), so the
 * page is dynamic. Cleared with the dynamic fetch observations.
 */
export function peekUncachedFetchObservation(): boolean {
  return _getState().uncachedFetchUrls.size > 0;
}

/**
 * Forget the fetches with no explicit cache config made so far, such as
 * middleware's, so only the page render's own fetches count.
 */
export function discardUncachedFetchObservation(): void {
  _getState().uncachedFetchUrls = new Set<string>();
}

export function consumeDynamicFetchObservations(): string[] {
  const state = _getState();
  const observed = [...state.dynamicFetchUrls].sort();
  state.dynamicFetchUrls = new Set<string>();
  state.uncachedFetchUrls = new Set<string>();
  return observed;
}

/**
 * Get tags collected during the current render pass.
 * Useful for associating page-level cache entries with all the
 * fetch tags used during rendering.
 */
export function getCollectedFetchTags(): string[] {
  return [..._getState().currentRequestTags];
}

/**
 * Set path-derived implicit tags for fetch cache reads in the current render.
 *
 * These are intentionally not persisted on fetch entries. They mirror Next.js
 * `softTags`: `revalidatePath()` should make a fetch miss while rendering the
 * affected route, without permanently coupling a shared fetch entry to one path.
 */
export function setCurrentFetchSoftTags(tags: string[]): void {
  _getState().currentFetchSoftTags = [...tags];
}

export function setCurrentFetchCacheMode(mode: FetchCacheMode | null): void {
  _getState().currentFetchCacheMode = mode;
}

export function setCurrentFetchRevalidate(revalidate: number | null): void {
  _getState().currentFetchRevalidate = revalidate;
}

export function setCurrentForceDynamicFetchDefault(enabled: boolean): void {
  _getState().currentForceDynamicFetchDefault = enabled;
}

/** Mark the current Pages Router render as a preview/draft render. */
export function setCurrentFetchDraftMode(enabled: boolean): void {
  _getState().isDraftMode = enabled;
}

function isNoStoreFetch(
  cacheDirective: RequestCache | undefined,
  nextOpts: NextFetchOptions | undefined,
): boolean {
  return (
    cacheDirective === "no-store" || cacheDirective === "no-cache" || nextOpts?.revalidate === 0
  );
}

// Note: `revalidate: false` is cacheable-indefinitely (it normalizes to
// INFINITE_CACHE), so it belongs here — and therefore conflicts with
// `only-no-store` — and must not be re-added to `isNoStoreFetch` above.
function isCacheableFetch(
  cacheDirective: RequestCache | undefined,
  nextOpts: NextFetchOptions | undefined,
): boolean {
  return (
    cacheDirective === "force-cache" ||
    nextOpts?.revalidate === false ||
    (typeof nextOpts?.revalidate === "number" && nextOpts.revalidate > 0)
  );
}

// The `next.revalidate` values Next.js's `validateRevalidate`
// (server/lib/patch-fetch.ts) accepts: `false`, or a number that isn't NaN and
// is greater than -1.
function isValidRevalidateValue(revalidate: unknown): boolean {
  return (
    revalidate === false ||
    (typeof revalidate === "number" && !Number.isNaN(revalidate) && revalidate > -1)
  );
}

// Returns true when the fetch call carries any defined `next.revalidate` value.
// Used by segment cache defaults (default-cache, default-no-store) where
// `revalidate: 0` and `revalidate: false` are both explicit opt-outs that
// should prevent the segment default from kicking in.
function hasExplicitRevalidateValue(nextOpts: NextFetchOptions | undefined): boolean {
  return nextOpts?.revalidate !== undefined;
}

// Matches upstream's `!currentFetchRevalidate` truthiness check in
// noFetchConfigAndForceDynamic.  `false` and `0` are both falsy, so they
// count as "no fetch revalidate config" for the force-dynamic default path.
function isFalsyRevalidate(nextOpts: NextFetchOptions | undefined): boolean {
  return !nextOpts?.revalidate;
}

function resolveSegmentCacheDirective(
  cacheDirective: RequestCache | undefined,
  nextOpts: NextFetchOptions | undefined,
  mode: FetchCacheMode | null,
  forceDynamicFetchDefault: boolean,
): RequestCache | undefined {
  // Explicit segment fetchCache modes (e.g. default-cache/default-no-store)
  // skip this guard and are handled below, taking precedence over the
  // force-dynamic no-store default.
  if (
    forceDynamicFetchDefault &&
    (!mode || mode === "auto") &&
    (cacheDirective === undefined || cacheDirective === "default") &&
    isFalsyRevalidate(nextOpts)
  ) {
    return "no-store";
  }

  if (!mode || mode === "auto") {
    return cacheDirective;
  }

  switch (mode) {
    case "force-cache":
      return "force-cache";
    case "force-no-store":
      return "no-store";
    case "only-cache": {
      if (isNoStoreFetch(cacheDirective, nextOpts)) {
        throw new Error(
          'Route segment config `fetchCache = "only-cache"` conflicts with no-store fetch.',
        );
      }
      return cacheDirective ?? "force-cache";
    }
    case "only-no-store": {
      if (isCacheableFetch(cacheDirective, nextOpts)) {
        throw new Error(
          'Route segment config `fetchCache = "only-no-store"` conflicts with cacheable fetch.',
        );
      }
      return cacheDirective ?? "no-store";
    }
    case "default-cache":
      return cacheDirective ?? (hasExplicitRevalidateValue(nextOpts) ? undefined : "force-cache");
    case "default-no-store":
      return cacheDirective ?? (hasExplicitRevalidateValue(nextOpts) ? undefined : "no-store");
  }

  return cacheDirective;
}

/**
 * Next.js's `hasNoExplicitCacheConfig` (server/lib/patch-fetch.ts): no route
 * `fetchCache` (even "auto"), no call-level cache mode other than "default",
 * and no `next.revalidate`. Tags don't count. With cacheComponents, a
 * prerender leaves such a fetch hanging. Like Next.js's `getNextField`, the
 * `revalidate` of `init.next` wins, and a Request input's own `next` is read
 * when `init` doesn't set one.
 */
function hasNoExplicitFetchCacheConfig(
  state: ReturnType<typeof _getState>,
  input: string | URL | Request,
  init: RequestInit | undefined,
): boolean {
  const requestedCacheDirective = getFetchCacheDirective(input, init);
  const initRevalidate = (
    (init as ExtendedRequestInit | undefined)?.next as NextFetchOptions | undefined
  )?.revalidate;
  const revalidate =
    initRevalidate !== undefined
      ? initRevalidate
      : input instanceof Request
        ? (input as Request & { next?: NextFetchOptions }).next?.revalidate
        : undefined;
  return (
    state.currentFetchCacheMode === null &&
    (requestedCacheDirective === undefined || requestedCacheDirective === "default") &&
    (revalidate === undefined || revalidate === null)
  );
}

function getFetchCacheDirective(
  input: string | URL | Request,
  init: RequestInit | undefined,
): RequestCache | undefined {
  if (init?.cache !== undefined) {
    return init.cache;
  }
  // Request.cache defaults to "default" even when the caller did not pass a
  // cache mode, so keep segment defaults free to apply in that case.
  if (!(input instanceof Request) || input.cache === "default") {
    return undefined;
  }
  return input.cache;
}

function buildFetchDedupeKey(request: Request, resolveOverride: unknown): string {
  const filteredHeaders = Array.from(request.headers.entries()).filter(
    ([key]) => !HEADER_BLOCKLIST.includes(key.toLowerCase()),
  );

  return JSON.stringify([
    request.method,
    filteredHeaders,
    request.mode,
    request.redirect,
    request.credentials,
    request.referrer,
    request.referrerPolicy,
    request.integrity,
    resolveOverride,
  ]);
}

function createFetchDedupeCandidate(
  input: string | URL | Request,
  init: RequestInit | undefined,
): { url: string; key: string } | null {
  if (init?.signal) {
    return null;
  }

  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return null;
  }

  if (init?.keepalive) {
    return null;
  }

  // RequestInit overrides a Request input too. Normalize whenever init is
  // present so the dedupe key describes the request that fetch will execute.
  // Eligible GET/HEAD requests have no body stream for this to disturb.
  const request = input instanceof Request && !init ? input : new Request(input, init);

  if ((request.method !== "GET" && request.method !== "HEAD") || request.keepalive) {
    return null;
  }

  return {
    url: request.url,
    key: buildFetchDedupeKey(request, getResolveOverride(input, init)),
  };
}

function buildDedupeClone(body: ReadableStream<Uint8Array> | null, source: Response): Response {
  const cloned = new Response(body, {
    status: source.status,
    statusText: source.statusText,
    headers: new Headers(source.headers),
  });
  Object.defineProperty(cloned, "url", {
    value: source.url,
    configurable: true,
    enumerable: true,
    writable: false,
  });
  if (_responseBodyRegistry && cloned.body) {
    _responseBodyRegistry.register(cloned, new WeakRef(cloned.body));
  }
  return cloned;
}

function cloneDedupeResponse(response: Response): [Response, Response] {
  // Mirrors Next.js' cloneResponse helper. Native Response.clone() has had
  // undici stream-lifetime bugs in Node, so tee explicitly and register the
  // branches for cleanup if the caller drops a body without consuming it.
  // Always construct fresh Response objects (even for bodyless responses) so
  // the dedupe entry's stored response and the caller's response are distinct
  // — mirrors Next.js, and avoids any "disturbed response" surprise if a
  // runtime tracks consumption state on shared references.
  if (!response.body) {
    return [buildDedupeClone(null, response), buildDedupeClone(null, response)];
  }

  const [body1, body2] = response.body.tee();
  return [buildDedupeClone(body1, response), buildDedupeClone(body2, response)];
}

/** Carries a shared foreground refresh's origin error past the cache-read fallback. */
class SharedFetchRefreshError extends Error {
  constructor(cause: unknown) {
    super("[vinext] fetch cache foreground refresh failed", { cause });
  }
}

// Like Next.js's patch-fetch, whose stale revalidation (`doOriginalFetch(true)`)
// doesn't pass the caller's `signal` through: the refresh is shared by every
// reader of the key, so no single reader's abort may cancel it. The request is
// built once from the whole effective init (method, body and the rest), and
// each attempt (the refresh and its retry) sends a clone of it, so a body is
// sent again. An init body replaces a Request input's without reading it. A
// reader that joins a refresh builds none.
function createUnsignaledFetch(
  input: string | URL | Request,
  init: RequestInit | undefined,
): () => Promise<Response> {
  let request: Request | undefined;
  return () => {
    request ??= new Request(input, { ...toRuntimeFetchInit(init), signal: null });
    return dedupeFetch(request.clone(), undefined);
  };
}

async function bufferFetchResponse(response: Response): Promise<BufferedFetchResponse> {
  return {
    body: response.body === null ? null : await response.arrayBuffer(),
    headers: [...response.headers],
    status: response.status,
    statusText: response.statusText,
    url: response.url,
  };
}

// Like Next.js's patch-fetch, a reader that joins a refresh gets a plain
// Response of the buffered copy, with no `url` or `redirected`. The cache write
// gets the origin's URL, which it stores.
function responseFromBuffer(buffered: BufferedFetchResponse, withUrl = false): Response {
  const response = new Response(buffered.body === null ? null : buffered.body.slice(0), {
    headers: buffered.headers,
    status: buffered.status,
    statusText: buffered.statusText,
  });
  if (withUrl) {
    Object.defineProperty(response, "url", {
      value: buffered.url,
      configurable: true,
      enumerable: true,
      writable: false,
    });
  }
  return response;
}

/**
 * Refresh a stale fetch entry in the foreground, sharing the refresh with
 * concurrent reads of the key in the same request through `pendingRefreshes`.
 *
 * Ported from Next.js's patch-fetch, which keeps the refresh in
 * `workStore.pendingRevalidates[cacheKey]` until its buffered copy is ready.
 * The refresh includes its retry: a refresh whose origin request fails tries
 * once more, and only then rejects every reader with the origin's error. The
 * reader that starts it gets a streamed clone of the origin response (the
 * origin response itself when it has no body), and a buffered copy serves the
 * other readers and the cache write.
 */
function refreshStaleFetchInForeground(
  pendingRefreshes: Map<string, Promise<BufferedFetchResponse>>,
  cacheKey: string,
  fetchFresh: () => Promise<Response>,
  write: (fresh: Response) => Promise<void>,
): Promise<Response> {
  const pending = pendingRefreshes.get(cacheKey);
  if (pending) return pending.then((buffered) => responseFromBuffer(buffered));

  const fresh = fetchFresh()
    .catch((err: unknown) => {
      console.error("[vinext] fetch cache foreground refresh failed, retrying:", err);
      return fetchFresh();
    })
    .then((origin) => {
      // Like Next.js's cloneResponse, a response without a body is shared as
      // is: there is no stream to disturb, and the reader keeps the origin's
      // own metadata (such as `type`).
      const [response, copy] = origin.body ? cloneDedupeResponse(origin) : [origin, origin];
      return { response, copy };
    });
  const buffered = fresh
    .then(({ copy }) => bufferFetchResponse(copy))
    .finally(() => {
      if (pendingRefreshes.get(cacheKey) === buffered) pendingRefreshes.delete(cacheKey);
    });
  // Its readers handle a rejection.
  buffered.catch(_noop);
  pendingRefreshes.set(cacheKey, buffered);

  // No reader waits for the cache write; the request's waitUntil keeps it
  // alive, as on a miss. A failed write keeps the fresh response.
  const written = buffered.then(
    (value) =>
      write(responseFromBuffer(value, true)).catch((err) => {
        console.error("[vinext] fetch cache write error:", err);
      }),
    _noop,
  );
  getRequestExecutionContext()?.waitUntil(written);

  return fresh.then(({ response }) => response);
}

function buildCachedFetchResponse(
  data: CachedFetchValue["data"],
  input: string | URL | Request,
): Response {
  const response = new Response(Buffer.from(data.body, "base64"), {
    status: data.status ?? 200,
    headers: data.headers,
  });
  // `data.url` is typed as required, but cached entries may cross a
  // serialization boundary (e.g. KV) where a legacy or third-party writer
  // never populated it — fall back to the request URL (what an uncached,
  // redirect-free fetch would report) so consumers that read `response.url`
  // (e.g. to resolve relative redirects) still see a usable absolute URL.
  Object.defineProperty(response, "url", {
    value: data.url ?? getFetchObservationUrl(input),
    configurable: true,
    enumerable: true,
    writable: false,
  });
  // Intentional change from the previous inline reconstruction: cached
  // responses now participate in body-stream cleanup too, so an unconsumed
  // cached body gets cancelled when the Response is GC'd instead of leaking.
  if (_responseBodyRegistry && response.body) {
    _responseBodyRegistry.register(response, new WeakRef(response.body));
  }
  return response;
}

function dedupeFetch(
  input: string | URL | Request,
  init: RequestInit | undefined,
): Promise<Response> {
  init = toRuntimeFetchInit(init);
  const state = _getState();
  const afterContext = isInsideUnifiedScope() ? getRequestContext().afterContext : null;
  // Once the request's dedupe entries have been released, at response close or
  // when a fully buffered response is returned (see releaseFetchDedupeEntries),
  // work that outlives the response, like after() callbacks, fetches without
  // memoization: an entry kept now would have nothing left to release it.
  if (!state.isFetchDedupeActive || afterContext?.fetchDedupeMaps === null) {
    return originalFetch(input, init);
  }

  const candidate = createFetchDedupeCandidate(input, init);
  if (!candidate) {
    return originalFetch(input, init);
  }

  const entriesByUrl = state.currentFetchDedupeEntries;
  if (afterContext) {
    (afterContext.fetchDedupeMaps ??= new Set()).add(entriesByUrl);
  }
  let entries = entriesByUrl.get(candidate.url);
  if (!entries) {
    entries = [];
    entriesByUrl.set(candidate.url, entries);
  }

  for (const entry of entries) {
    if (entry.key !== candidate.key) continue;

    // Count this caller, so a release while it waits keeps the response for it.
    entry.waiters += 1;
    return entry.promise.then(() => {
      entry.waiters -= 1;
      if (!entry.response) {
        throw new Error("[vinext] Missing deduped fetch response");
      }
      // Released: the last caller that joined before the release takes the
      // kept branch itself, so none outlives the callers.
      if (entry.waiters === 0 && afterContext?.fetchDedupeMaps === null) {
        const response = entry.response;
        entry.response = null;
        return response;
      }
      const [responseForCaller, responseForFutureCaller] = cloneDedupeResponse(entry.response);
      entry.response = responseForFutureCaller;
      return responseForCaller;
    });
  }

  const promise = originalFetch(input, init);
  const entry: FetchDedupeEntry = {
    key: candidate.key,
    promise,
    response: null,
    waiters: 0,
  };
  entries.push(entry);

  return promise.then(
    (response) => {
      // The entries were released before this fetch settled: no later caller
      // can join, so keep a branch only for the callers already waiting.
      if (afterContext?.fetchDedupeMaps === null && entry.waiters === 0) return response;
      // entry.response holds an unconsumed tee'd branch until the request's
      // response closes, when releaseFetchDedupeEntries cancels and drops it.
      // Waiting for the GC is not enough: on workerd the branch's stream keeps
      // the request's async context frame, which holds this context through a
      // strong handle, so the context would never be collected.
      const [responseForCaller, responseForFutureCaller] = cloneDedupeResponse(response);
      entry.response = responseForFutureCaller;
      return responseForCaller;
    },
    (err) => {
      // Drop the failed entry so a later fetch to the same URL within this
      // render scope can retry instead of chaining on the rejected promise.
      // Mirrors React.cache() retry-on-error semantics in Next.js, where a
      // new call site naturally creates a fresh cache entry.
      const idx = entries.indexOf(entry);
      if (idx !== -1) entries.splice(idx, 1);
      throw err;
    },
  );
}

/**
 * Create a patched fetch function with Next.js caching semantics.
 *
 * The patched fetch:
 * 1. Checks `cache` and `next` options to determine caching behavior
 * 2. On cache hit, returns the cached response without hitting the network
 * 3. On cache miss, fetches from network, stores in cache, returns response
 * 4. Respects `next.revalidate` for TTL-based revalidation
 * 5. Respects `next.tags` for tag-based invalidation via revalidateTag()
 */
function createPatchedFetch(): typeof globalThis.fetch {
  // Only cacheComponents renders read the uncached-fetch observations, so
  // standard builds skip recording them and keep the plain fetch promise.
  // Decided once, when the patch is installed.
  const tracksUncachedFetches = String(process.env.__NEXT_CACHE_COMPONENTS) === "true";
  const patchedFetch = async function patchedFetch(
    input: string | URL | Request,
    init?: RequestInit,
    span?: FrameworkSpan,
  ): Promise<Response> {
    // Draft mode skips the fetch cache entirely, before segment fetchCache
    // config or tag handling: the cache key doesn't cover draft state, so a
    // preview request would read the published entry or seed draft content
    // into it. Mirrors Next.js's `workStore.isDraftMode` fallback to the
    // (deduped) original fetch in server/lib/patch-fetch.ts, which passes
    // `init` through unchanged.
    const state = _getState();
    if (state.isDraftMode || isDraftModeEnabled()) {
      recordDynamicFetchObservation(input);
      return dedupeFetch(input, init);
    }

    const nextOpts = (init as ExtendedRequestInit | undefined)?.next as
      | NextFetchOptions
      | undefined;
    const hasWorkContext =
      isInsideUnifiedScope() || _als.getStore() !== undefined || _fallbackState.isFetchDedupeActive;
    const fetchIdx = hasWorkContext ? (state.nextFetchId ?? 1) + 1 : undefined;
    if (fetchIdx !== undefined) state.nextFetchId = fetchIdx;
    const recordFetchOutcome = (
      response: Response,
      cacheStatus: "hit" | "miss" | "skip",
      cacheReason: string,
    ): Response => {
      if (fetchIdx !== undefined) {
        span?.setAttributes({
          "next.fetch.idx": fetchIdx,
          "next.fetch.cache_status": cacheStatus,
          "next.fetch.cache_reason": cacheReason,
        });
      }
      return response;
    };
    const fetchCacheMode = state.currentFetchCacheMode;
    const requestedCacheDirective = getFetchCacheDirective(input, init);
    const hasNoExplicitCacheConfig =
      tracksUncachedFetches && hasNoExplicitFetchCacheConfig(state, input, init);
    // Next.js's `validateRevalidate` throws "Invalid revalidate value" for this
    // whatever the fetch's other cache settings (unless they force it to 0,
    // which makes the page dynamic anyway), so Next.js never stores its page.
    // Count it as uncached in every combination.
    if (
      tracksUncachedFetches &&
      nextOpts?.revalidate !== undefined &&
      !isValidRevalidateValue(nextOpts.revalidate)
    ) {
      markNoCacheConfigFetch(input, true);
    }
    const cacheDirective = resolveSegmentCacheDirective(
      requestedCacheDirective,
      nextOpts,
      fetchCacheMode,
      state.currentForceDynamicFetchDefault,
    );
    const skipReason =
      fetchCacheMode === "force-no-store" ||
      fetchCacheMode === "only-no-store" ||
      fetchCacheMode === "default-no-store"
        ? `fetchCache = ${fetchCacheMode}`
        : cacheDirective === "no-store" || cacheDirective === "no-cache"
          ? `cache: ${cacheDirective}`
          : nextOpts?.revalidate === 0
            ? "revalidate: 0"
            : "auto no cache";

    // Determine caching behavior:
    // - cache: 'no-store' → skip cache entirely
    // - cache: 'force-cache' → cache indefinitely (revalidate = Infinity)
    // - next.revalidate: false → cache indefinitely (same as force-cache)
    // - next.revalidate: 0 → same as 'no-store'
    // - next.revalidate: N → cache for N seconds
    // - No cache/next options → default behavior (no caching, pass-through)

    // If no caching options at all, just pass through to original fetch
    if (!nextOpts && !cacheDirective) {
      recordAutoNoCacheFetchObservation(input, hasNoExplicitCacheConfig);
      return recordFetchOutcome(await dedupeFetch(input, init), "skip", "auto no cache");
    }

    // Explicit no-store or no-cache — bypass cache entirely
    // Deliberate divergence from upstream: Next.js only calls
    // markCurrentScopeAsDynamic for 'no-store'/revalidate: 0, while 'no-cache'
    // merely opts the fetch out of caching. We conservatively mark the page
    // dynamic for 'no-cache' too, since its response is never reusable.
    if (
      cacheDirective === "no-store" ||
      cacheDirective === "no-cache" ||
      nextOpts?.revalidate === 0
    ) {
      // Strip the `next` property before passing to real fetch
      const cleanInit = stripNextFromInit(init);
      markUncachedFetchForPageOutput(input);
      const staticShellHole = suspendUncachedPageFetch();
      if (staticShellHole) return staticShellHole;
      return recordFetchOutcome(await dedupeFetch(input, cleanInit), "skip", skipReason);
    }

    // Safety: when per-user auth headers are present and the developer hasn't
    // explicitly opted into caching with `cache: 'force-cache'` or an explicit
    // `next.revalidate`, skip the fetch cache so one user's response isn't
    // reused for another through it. This doesn't keep the value out of a
    // stored page (see below). Developers who understand the implications can still force
    // caching by using `cache: 'force-cache'` or `next: { revalidate: N }`.
    // This is an automatic safety bypass, not an explicit opt-out, so it does
    // NOT mark the page dynamic via markDynamicUsage(), and a static page that
    // makes this fetch is still stored. Next.js does the same: an `autoNoCache`
    // fetch doesn't make the page dynamic ("we don't consider autoNoCache to
    // switch to dynamic for ISR", server/lib/patch-fetch.ts). Outside a
    // "use cache" or unstable_cache scope, the fetch is still recorded as a
    // dynamic fetch observation, which keeps the layout that made it out of
    // static layout reuse and, except under force-static, marks the client
    // navigation cache metadata dynamic.
    // Ordering is deliberate: an explicit `no-store`/`no-cache`/`revalidate: 0`
    // takes the stronger branch above and fully marks the page dynamic even
    // when auth headers are present — this bypass only handles auth-keyed
    // fetches that would otherwise be implicitly cacheable.
    const hasExplicitCacheOpt =
      cacheDirective === "force-cache" ||
      nextOpts?.revalidate === false ||
      (typeof nextOpts?.revalidate === "number" && nextOpts.revalidate > 0);
    if (!hasExplicitCacheOpt && hasAuthHeaders(input, init)) {
      const cleanInit = stripNextFromInit(init);
      recordAutoNoCacheFetchObservation(input, hasNoExplicitCacheConfig);
      return recordFetchOutcome(await dedupeFetch(input, cleanInit), "skip", "auto no cache");
    }

    const tags = encodeCacheTags(nextOpts?.tags ?? []);

    // Determine revalidation period
    let revalidateSeconds: number;
    if (cacheDirective === "force-cache") {
      // force-cache means cache indefinitely (we use a very large number)
      revalidateSeconds =
        nextOpts?.revalidate && typeof nextOpts.revalidate === "number"
          ? nextOpts.revalidate
          : ONE_YEAR_SECONDS;
    } else if (nextOpts?.revalidate === false) {
      // revalidate: false means cache indefinitely
      revalidateSeconds = ONE_YEAR_SECONDS;
    } else if (typeof nextOpts?.revalidate === "number" && nextOpts.revalidate > 0) {
      revalidateSeconds = nextOpts.revalidate;
    } else {
      // During prerender, a fetch without an explicit cache lifetime inherits
      // the active route's revalidate value in Next.js. Tags make this fetch
      // cacheable, but do not independently make it cache indefinitely.
      if (tags.length > 0) {
        const routeRevalidate = _getState().currentFetchRevalidate;
        if (routeRevalidate === 0) {
          const cleanInit = stripNextFromInit(init);
          markUncachedFetchForPageOutput(input);
          const staticShellHole = suspendUncachedPageFetch();
          if (staticShellHole) return staticShellHole;
          return recordFetchOutcome(await dedupeFetch(input, cleanInit), "skip", "revalidate: 0");
        }
        // Tags aren't a cache config, so with cacheComponents Next.js leaves
        // this fetch hanging in a prerender unless the route or call sets one.
        // Its fetch cache entry stays.
        markNoCacheConfigFetch(input, hasNoExplicitCacheConfig);
        revalidateSeconds =
          routeRevalidate === null || routeRevalidate === Infinity
            ? ONE_YEAR_SECONDS
            : routeRevalidate;
      } else {
        // next: {} with no revalidate or tags — pass through
        const cleanInit = stripNextFromInit(init);
        recordAutoNoCacheFetchObservation(input, hasNoExplicitCacheConfig);
        return recordFetchOutcome(await dedupeFetch(input, cleanInit), "skip", "auto no cache");
      }
    }
    const cacheReason =
      fetchCacheMode === "force-cache" || fetchCacheMode === "default-cache"
        ? `fetchCache = ${fetchCacheMode}`
        : `revalidate: ${nextOpts?.revalidate === false || cacheDirective === "force-cache" ? 0xfffffffe : revalidateSeconds}`;

    if (typeof nextOpts?.revalidate === "number" && nextOpts.revalidate > 0) {
      // Upstream mutates the active prerender store when an explicit fetch
      // lifetime is shorter. Later metadata-only fetches inherit that live
      // minimum rather than the route's original segment-config seed.
      lowerCurrentFetchRevalidate(nextOpts.revalidate);
      // Only this explicit lifetime shortens the page's. A fetch without a
      // numeric `next.revalidate` (force-cache, `revalidate: false`, tags only
      // or a fetchCache default) stores its entry for a year or the route's
      // revalidate, but leaves a `revalidate = false` page indefinite: Next.js
      // lowers the prerender store only when the fetch's own revalidate is
      // shorter (server/lib/patch-fetch.ts).
      recordFiniteFetchRevalidate(nextOpts.revalidate);
    }
    const reqTags = _getState().currentRequestTags;
    for (const tag of tags) {
      if (!reqTags.includes(tag)) {
        reqTags.push(tag);
      }
    }

    const softTags = _getState().currentFetchSoftTags;
    let fetchInit: RequestInit | undefined;
    ({ input, init: fetchInit } = snapshotFetchRequest(input, stripNextFromInit(init)));
    const initBody = fetchInit.body;
    if (initBody !== undefined && initBody !== null && !isKeyableInitBody(initBody)) {
      // Any other body (an async iterable, or an object the runtime converts
      // to a string) is built into a Request as fetch itself would, and that
      // Request's bytes are keyed and it is sent.
      const runtimeInit = toRuntimeFetchInit(fetchInit);
      input = new Request(input, runtimeInit);
      builtBodyRequests.add(input);
      // On workerd the Request can't hold a cache mode workerd rejects. Keep
      // the caller's mode for the cache key: Next.js builds the key from
      // `init.cache` before deleting it on the edge. Every send drops it again.
      fetchInit = runtimeInit === fetchInit ? {} : { cache: fetchInit.cache };
    }
    let cacheKey: string;
    try {
      cacheKey = await buildFetchCacheKey(input, fetchInit);
      // Cache-key generation may consume and stash request bodies on fetchInit;
      // normalize again so the real fetch receives the restored body.
      fetchInit = stripNextFromInit(fetchInit);
    } catch (err) {
      if (
        err instanceof BodyTooLargeForCacheKeyError ||
        err instanceof SkipCacheKeyGenerationError
      ) {
        fetchInit = stripNextFromInit(fetchInit);
        // The developer opted into caching but we couldn't build a cache key
        // (body too large / unserializable). That is an internal vinext
        // limitation, not an explicit uncached-fetch decision, so additionally
        // record the dynamic fetch observation (outside a cache scope) without
        // marking the page dynamic. A static page that makes this fetch is
        // still stored.
        recordDynamicFetchObservation(input);
        return recordFetchOutcome(await dedupeFetch(input, fetchInit), "miss", cacheReason);
      }
      throw err;
    }
    const handler = getDataCacheHandler();
    let mustBypassPendingRevalidation = _hasPendingRevalidatedTag([...tags, ...softTags]);

    // A stale entry this fetch refreshes, kept for the miss path below if the
    // refresh fails.
    let staleEntry: CacheHandlerValue | undefined;
    // Passed to this fetch's read and its write, so a handler can tell a write
    // filling what that read missed.
    const cacheRead = {};

    // Try cache first. Like Next.js's patch-fetch, an on-demand revalidation
    // skips the read but still fetches and stores the fresh response.
    try {
      let cached =
        mustBypassPendingRevalidation || _isOnDemandRevalidate()
          ? null
          : await handler.get(cacheKey, {
              kind: "FETCH",
              tags,
              softTags,
              revalidate: revalidateSeconds,
              cacheRead,
            });
      if (
        cached?.value?.kind === "FETCH" &&
        _hasPendingRevalidatedTag([...(cached.value.tags ?? []), ...tags, ...softTags])
      ) {
        mustBypassPendingRevalidation = true;
        cached = null;
      }
      if (cached?.value && cached.value.kind === "FETCH" && cached.cacheState !== "stale") {
        // Awaited so the rewrite of this old body can't land after a later write
        // of the key. A failed rewrite keeps the hit.
        await lowerFetchCacheRevalidateIfNeeded(
          handler,
          cacheKey,
          cached.value,
          tags,
          revalidateSeconds,
        ).catch((err) => {
          console.error("[vinext] fetch cache write error:", err);
        });
        const cachedData = cached.value.data;
        return recordFetchOutcome(buildCachedFetchResponse(cachedData, input), "hit", cacheReason);
      }

      // Stale entry: an App Router render that persists its output (ISR
      // regeneration) or a cache scope refetches it first; anything else
      // returns it and refetches in the background.
      if (cached?.value && cached.value.kind === "FETCH" && cached.cacheState === "stale") {
        staleEntry = cached;
        if (shouldRefreshStaleFetchFirst()) {
          // Concurrent reads of this stale entry in the request share one
          // refresh.
          const staleForWrite = cached;
          const response = await refreshStaleFetchInForeground(
            _getState().pendingForegroundFetchRefreshes,
            cacheKey,
            createUnsignaledFetch(input, fetchInit),
            (fresh) =>
              writeFetchCacheResponse(handler, cacheKey, fresh, tags, revalidateSeconds, {
                cloneForReturn: false,
                staleEntry: staleForWrite,
              }),
          ).catch((err: unknown) => {
            throw new SharedFetchRefreshError(err);
          });
          return recordFetchOutcome(response, "miss", cacheReason);
        }

        const staleData = cached.value.data;

        // Background refetch — deduped so only one in-flight refetch runs
        // per cache key, preventing thundering herd on popular endpoints.
        if (!pendingRefetches.has(cacheKey)) {
          const refetchPromise = originalFetch(input, toRuntimeFetchInit(fetchInit))
            .then(async (freshResp) => {
              await writeFetchCacheResponse(handler, cacheKey, freshResp, tags, revalidateSeconds, {
                cloneForReturn: false,
                staleEntry: cached,
              });
            })
            .catch((err) => {
              const url =
                typeof input === "string"
                  ? input
                  : input instanceof URL
                    ? input.toString()
                    : input.url;
              console.error(
                `[vinext] fetch cache background revalidation failed for ${url} (key=${cacheKey.slice(0, 12)}...):`,
                err,
              );
            })
            .finally(() => {
              // Only clear if we still own the slot — the timeout may have
              // already replaced it with a newer refetch promise.
              if (pendingRefetches.get(cacheKey) === refetchPromise) {
                pendingRefetches.delete(cacheKey);
              }
              clearTimeout(timeoutId);
            });

          pendingRefetches.set(cacheKey, refetchPromise);

          // Safety net: if the upstream fetch hangs forever, force-clean the
          // dedup entry so future stale hits can retry instead of being
          // permanently suppressed.
          const timeoutId = setTimeout(() => {
            if (pendingRefetches.get(cacheKey) === refetchPromise) {
              pendingRefetches.delete(cacheKey);
            }
          }, DEDUP_TIMEOUT_MS);

          getRequestExecutionContext()?.waitUntil(refetchPromise);
        }

        // Return stale data immediately
        return recordFetchOutcome(buildCachedFetchResponse(staleData, input), "hit", cacheReason);
      }
    } catch (cacheErr) {
      // A failed shared refresh already retried: its readers get the origin's
      // error instead of each fetching again.
      if (cacheErr instanceof SharedFetchRefreshError) throw cacheErr.cause;
      // Cache read failed — fall through to network
      console.error("[vinext] fetch cache read error:", cacheErr);
    }

    // Cache miss — fetch from network
    const response = await (mustBypassPendingRevalidation
      ? originalFetch(input, toRuntimeFetchInit(fetchInit))
      : dedupeFetch(input, fetchInit));

    const cacheValue = await buildFetchCacheValue(response, tags, revalidateSeconds);
    if (cacheValue) {
      const write = handler
        .set(cacheKey, cacheValue, {
          fetchCache: true,
          tags,
          revalidate: revalidateSeconds,
          cacheRead,
          ...(staleEntry ? { staleEntry } : {}),
        })
        .catch((err) => {
          console.error("[vinext] fetch cache write error:", err);
        });
      // Next.js keeps the request alive for its pending fetch cache writes, so
      // an on-demand revalidation's fresh response is stored.
      getRequestExecutionContext()?.waitUntil(write);
    }

    return recordFetchOutcome(response, "miss", cacheReason);
  };

  return ((input: string | URL | Request, init?: RequestInit) => {
    if ((init?.next as InternalNextFetchOptions | undefined)?.internal === true) {
      return originalFetch(input, init);
    }
    // Like Next.js's prerender, the build's static shell validation leaves a
    // page fetch with no cache config unissued: whoever consumes it suspends.
    // https://github.com/vercel/next.js/blob/canary/packages/next/src/server/lib/patch-fetch.ts
    if (tracksUncachedFetches && isInPrerenderStaticShellRender() && !isInsideAnyCacheScope()) {
      const state = _getState();
      const render = getPrerenderStaticShellRender();
      const hanging =
        render &&
        !state.isDraftMode &&
        !isDraftModeEnabled() &&
        hasNoExplicitFetchCacheConfig(state, input, init)
          ? makePrerenderStaticShellHangingPromise<Response>("fetch()")
          : null;
      if (render && hanging) {
        return ConsumptionTrackedPromise.unissued(
          hanging,
          { url: getFetchObservationUrl(input) },
          render,
        );
      }
    }
    // The build's static shell validation waits for the fetch. A fetch it
    // leaves hanging (an explicit `no-store`) opens its hole once the caller
    // reads the returned promise, not when the fetch's own code returns it.
    const run = () =>
      trackPrerenderStaticShellTask(() =>
        traceAppFetch(input, init, (span) => patchedFetch(input, init, span)),
      );
    const { result, read } = runForPrerenderStaticShellCaller(() =>
      tracksUncachedFetches ? recordUncachedFetchWhenConsumed(run) : run(),
    );
    if (!read) return result;
    if (result instanceof ConsumptionTrackedPromise) {
      result.staticShellCallerRead = read;
      return result;
    }
    return trackPromiseUse(result, read);
  }) as typeof globalThis.fetch;
}

/**
 * Strip the `next` property from RequestInit before passing to real fetch.
 * The `next` property is not a standard fetch option and would cause warnings
 * in some environments.
 *
 * The segment's fetchCache mode is never written into the init: like Next.js
 * (server/lib/patch-fetch.ts), it only steers the data cache, and the request
 * keeps the caller's own `cache` option.
 */
function stripNextFromInit(init?: RequestInit): RequestInit | undefined {
  if (!init) {
    return undefined;
  }
  const castInit = init as ExtendedRequestInit;
  const { next: _next, _ogBody, ...rest } = castInit;
  // Restore the original body if it was stashed by serializeBody (e.g. after
  // consuming a ReadableStream for cache key generation).
  if (_ogBody !== undefined) {
    rest.body = _ogBody;
  }
  return Object.keys(rest).length > 0 ? rest : undefined;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Fetch patching — install once, not per-request.
// The patched fetch uses _getState() internally, which reads from ALS
// (concurrent), _fallbackState while withFetchCache() is active, or a
// throwaway state, so per-request isolation is handled at the state level,
// not by swapping globalThis.fetch.
// ---------------------------------------------------------------------------

const _PATCH_KEY = Symbol.for("vinext.fetchCache.patchInstalled");
const _g = globalThis as unknown as Record<PropertyKey, unknown>;

function _ensurePatchInstalled(): void {
  if (_g[_PATCH_KEY]) return;
  _g[_PATCH_KEY] = true;
  globalThis.fetch = createPatchedFetch();
}

/**
 * Install the patched fetch and reset per-request tag state.
 * Returns a cleanup function that clears tags.
 *
 * @deprecated Prefer `runWithFetchCache()` which uses `AsyncLocalStorage.run()`
 * for proper per-request isolation in concurrent environments.
 *
 * Usage:
 *   const cleanup = withFetchCache();
 *   try { await render(); } finally { cleanup(); }
 */
export function withFetchCache(): () => void {
  _ensurePatchInstalled();
  _resetFallbackState(true);

  return () => {
    _resetFallbackState(false);
  };
}

/**
 * Run an async function with patched fetch caching enabled.
 * Uses `AsyncLocalStorage.run()` for proper per-request isolation
 * of collected fetch tags in concurrent server environments.
 */
export async function runWithFetchCache<T>(fn: () => Promise<T>): Promise<T> {
  _ensurePatchInstalled();
  if (isInsideUnifiedScope()) {
    return await runWithUnifiedStateMutation((uCtx) => {
      uCtx.currentRequestTags = [];
      uCtx.currentFetchSoftTags = [];
      uCtx.dynamicFetchUrls = new Set<string>();
      uCtx.uncachedFetchUrls = new Set<string>();
      uCtx.isFetchDedupeActive = true;
      uCtx.pendingForegroundFetchRefreshes = new Map();
      uCtx.currentFetchDedupeEntries = new Map();
      uCtx.nextFetchId = 1;
    }, fn);
  }
  return _als.run(
    {
      currentRequestTags: [],
      currentFetchSoftTags: [],
      currentFetchCacheMode: null,
      currentFetchRevalidate: null,
      currentForceDynamicFetchDefault: false,
      isDraftMode: false,
      dynamicFetchUrls: new Set<string>(),
      uncachedFetchUrls: new Set<string>(),
      isFetchDedupeActive: true,
      pendingForegroundFetchRefreshes: new Map(),
      currentFetchDedupeEntries: new Map(),
      nextFetchId: 1,
    },
    fn,
  );
}

/**
 * Activate per-render fetch memoization without resetting request fetch tags.
 * Next.js request memoization is scoped to React render work, not the whole
 * request pipeline, so route handlers and middleware stay observable.
 *
 * ALS scope lifetime: when `fn` returns synchronously (e.g. wrapping a
 * `renderToReadableStream` call), the ALS scope established here only covers
 * the synchronous portion. Any fetch work that happens later during async
 * stream consumption falls back to the parent ALS store, which is fine when
 * the parent already activated dedupe (the common dispatch case) but means
 * standalone callers must keep the dedupe scope alive across consumption.
 */
export function runWithFetchDedupe<T>(fn: () => T): T;
export function runWithFetchDedupe<T>(fn: () => Promise<T>): Promise<T>;
export function runWithFetchDedupe<T>(fn: () => T | Promise<T>): T | Promise<T> {
  _ensurePatchInstalled();
  const state = _getState();
  if (state.isFetchDedupeActive) {
    return fn();
  }

  if (isInsideUnifiedScope()) {
    return runWithUnifiedStateMutation((uCtx) => {
      uCtx.isFetchDedupeActive = true;
      uCtx.currentFetchDedupeEntries = new Map();
    }, fn);
  }

  return _als.run(
    {
      ...state,
      isFetchDedupeActive: true,
      currentFetchDedupeEntries: new Map(),
    },
    fn,
  );
}

/**
 * Install the patched fetch without creating a standalone ALS scope.
 *
 * `runWithFetchCache()` is the standalone helper: it installs the patch and
 * creates an isolated per-request tag store. The unified request context owns
 * that isolation itself via `currentRequestTags`, so callers inside
 * `runWithRequestContext()` only need the process-global fetch monkey-patch.
 */
export function ensureFetchPatch(): void {
  _ensurePatchInstalled();
}

/**
 * Get the original (unpatched) fetch function.
 * Useful for internal code that should bypass caching.
 */
export function getOriginalFetch(): typeof globalThis.fetch {
  return originalFetch;
}
