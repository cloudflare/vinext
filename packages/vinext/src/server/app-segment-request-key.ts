/**
 * Segment request keys: the names Next.js gives each segment of a route in the
 * segment-cache protocol (`Next-Router-Segment-Prefetch` header values and the
 * `.segments/<key>.segment.rsc` build files).
 *
 * The encoding is Next.js 16.4.6's, from
 * `shared/lib/segment-cache/segment-value-encoding.ts`
 * (`createSegmentRequestKeyPart`, `appendSegmentRequestKeyPart`,
 * `encodeToFilesystemAndURLSafeString`), with the param types of
 * `shared/lib/router/utils/get-segment-param.tsx` and
 * `server/app-render/get-short-dynamic-param-type.tsx`. A key never contains a
 * param value or a bracket pattern name: `[teamSlug]` is `$d$teamSlug`. That
 * keeps the keys (and the vinext element ids built from them) identical for
 * every value of the param.
 *
 * Vinext additions, each the inverse or a total version of a Next.js function:
 * - decoding a key part back to its app-directory folder name, so a vinext tree
 *   path (`/[teamSlug]/(domains)/settings`) and its key
 *   (`/$d$teamSlug/!KGRvbWFpbnMp/settings`) convert both ways;
 * - a value with characters above U+00FF is UTF-8 encoded under a `!!` prefix,
 *   where Next.js's `btoa` would throw. `!` cannot start a base64url string, so
 *   `!!` never collides with Next.js's `!` form.
 *
 * Pure module: no Node or DOM APIs beyond `btoa`/`atob`/`TextEncoder`, so the
 * server, the build and the browser share it.
 */

/** The root segment's key. Sent and stored as `/_index` (see below). */
export const ROOT_SEGMENT_REQUEST_KEY = "";
/** The metadata/viewport head of a route. */
export const HEAD_SEGMENT_REQUEST_KEY = "/_head";
/** The route tree (`TreePrefetch`) of a route. */
export const TREE_SEGMENT_REQUEST_KEY = "/_tree";
/** The whole prerendered page payload. */
export const FULL_SEGMENT_REQUEST_KEY = "/_full";

function bytesOf(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  return value instanceof ArrayBuffer
    ? new Uint8Array(value)
    : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

/**
 * Whether a stored segment is a `/_full` that holds the page's payload byte
 * for byte, as Next.js's `/_full` does (collect-segment-data.tsx:327): a store
 * then keeps the payload once and serves `/_full` from it. Every writer and
 * reader that dedupes `/_full` (the Static Assets and KV adapters, the Nitro
 * output, the cache seed) asks this, so they agree on what a copy is.
 */
export function isFullSegmentPayloadCopy(
  segmentKey: string,
  segment: ArrayBuffer | ArrayBufferView,
  payload: ArrayBuffer | ArrayBufferView,
): boolean {
  if (segmentKey !== FULL_SEGMENT_REQUEST_KEY) return false;
  const a = bytesOf(segment);
  const b = bytesOf(payload);
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}
/**
 * The root segment on the wire and on disk. Next.js normalizes `''` to
 * `/_index` on both ends (segment-cache/cache.ts and collect-segment-data.tsx).
 */
export const INDEX_SEGMENT_REQUEST_KEY = "/_index";

export const PAGE_SEGMENT = "__PAGE__";
export const DEFAULT_SEGMENT = "__DEFAULT__";
/** FlightRouterState's Not Found segment; its key part drops the slash. */
export const NOT_FOUND_SEGMENT = "/_not-found";

/** Next.js's INTERCEPTION_ROUTE_MARKERS, in its order (longest marker first). */
export const INTERCEPTION_ROUTE_MARKERS = ["(..)(..)", "(.)", "(..)", "(...)"] as const;
export type InterceptionRouteMarker = (typeof INTERCEPTION_ROUTE_MARKERS)[number];

/** Next.js's DynamicParamTypesShort. */
export type SegmentParamType =
  | "c"
  | "ci(..)(..)"
  | "ci(.)"
  | "ci(..)"
  | "ci(...)"
  | "oc"
  | "d"
  | "di(..)(..)"
  | "di(.)"
  | "di(..)"
  | "di(...)";

const SEGMENT_PARAM_TYPES: ReadonlySet<string> = new Set<SegmentParamType>([
  "c",
  "ci(..)(..)",
  "ci(.)",
  "ci(..)",
  "ci(...)",
  "oc",
  "d",
  "di(..)(..)",
  "di(.)",
  "di(..)",
  "di(...)",
]);

export type SegmentParam = { paramName: string; paramType: SegmentParamType };

/** A FlightRouterState segment: a static name or `[paramName, paramKey, type]`. */
export type FlightSegment = string | readonly [string, string, string];

// Next.js: "match the most common characters found in a route param. It
// excludes anything that might not be cross-platform filesystem compatible".
const SIMPLE_VALUE_RE = /^[a-zA-Z0-9\-_@]+$/;
const BASE64URL_RE = /^[A-Za-z0-9\-_]*$/;

function toBase64Url(binary: string): string {
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(value: string): string | null {
  if (!BASE64URL_RE.test(value)) return null;
  const base64 = value.replace(/-/g, "+").replace(/_/g, "/");
  try {
    return atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
  } catch {
    return null;
  }
}

function isLatin1(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) > 0xff) return false;
  }
  return true;
}

/**
 * Next.js's `encodeToFilesystemAndURLSafeString`: the value itself when it is
 * simple, else `!` + base64url of it. Values Next.js's `btoa` rejects (any
 * character above U+00FF) become `!!` + base64url of their UTF-8 bytes.
 */
export function encodeSegmentKeyValue(value: string): string {
  if (SIMPLE_VALUE_RE.test(value)) return value;
  if (isLatin1(value)) return "!" + toBase64Url(value);
  let binary = "";
  for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
  return "!!" + toBase64Url(binary);
}

/** Inverse of `encodeSegmentKeyValue`; null for a malformed value. */
export function decodeSegmentKeyValue(encoded: string): string | null {
  if (encoded.startsWith("!!")) {
    const binary = fromBase64Url(encoded.slice(2));
    if (binary === null) return null;
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return null;
    }
  }
  if (encoded.startsWith("!")) return fromBase64Url(encoded.slice(1));
  return SIMPLE_VALUE_RE.test(encoded) ? encoded : null;
}

/**
 * Next.js's `getSegmentParam` with the short type of `dynamicParamTypes`:
 * `[id]` → d, `[...slug]` → c, `[[...slug]]` → oc, and the intercepted forms
 * `(.)[id]` → `di(.)`, `(..)[...slug]` → `ci(..)`. As in Next.js, an
 * interception marker before an optional catch-all is dropped (`oc`).
 */
export function getSegmentParam(folderName: string): SegmentParam | null {
  const marker = INTERCEPTION_ROUTE_MARKERS.find((candidate) => folderName.startsWith(candidate));
  const segment = marker ? folderName.slice(marker.length) : folderName;
  if (segment.startsWith("[[...") && segment.endsWith("]]")) {
    return { paramName: segment.slice(5, -2), paramType: "oc" };
  }
  if (segment.startsWith("[...") && segment.endsWith("]")) {
    return {
      paramName: segment.slice(4, -1),
      paramType: marker ? (`ci${marker}` as SegmentParamType) : "c",
    };
  }
  if (segment.startsWith("[") && segment.endsWith("]")) {
    return {
      paramName: segment.slice(1, -1),
      paramType: marker ? (`di${marker}` as SegmentParamType) : "d",
    };
  }
  return null;
}

/** Next.js's `createSegmentRequestKeyPart`, for a FlightRouterState segment. */
export function createSegmentRequestKeyPart(segment: FlightSegment): string {
  if (typeof segment === "string") {
    return segment === NOT_FOUND_SEGMENT ? "_not-found" : encodeSegmentKeyValue(segment);
  }
  return "$" + segment[2] + "$" + encodeSegmentKeyValue(segment[0]);
}

/** Next.js's `appendSegmentRequestKeyPart`; `children` adds no slot part. */
export function appendSegmentRequestKeyPart(
  parentRequestKey: string,
  parallelRouteKey: string,
  childRequestKeyPart: string,
): string {
  const slotKey =
    parallelRouteKey === "children"
      ? childRequestKeyPart
      : `@${encodeSegmentKeyValue(parallelRouteKey)}/${childRequestKeyPart}`;
  return parentRequestKey + "/" + slotKey;
}

/**
 * The key part of an app-directory folder name, as Next.js derives it from the
 * loader tree: a dynamic folder becomes `$<type>$<name>`, anything else is a
 * static segment. A `@slot` folder is the slot part of
 * `appendSegmentRequestKeyPart` (`@` + encoded name).
 */
export function createSegmentRequestKeyPartFromFolderName(folderName: string): string {
  if (folderName.startsWith("@") && folderName.length > 1) {
    return "@" + encodeSegmentKeyValue(folderName.slice(1));
  }
  const param = getSegmentParam(folderName);
  if (param) return createSegmentRequestKeyPart([param.paramName, "", param.paramType]);
  return createSegmentRequestKeyPart(folderName);
}

function folderNameForParam(paramName: string, paramType: SegmentParamType): string {
  if (paramType === "oc") return `[[...${paramName}]]`;
  if (paramType === "d") return `[${paramName}]`;
  if (paramType === "c") return `[...${paramName}]`;
  // `di(.)` → `(.)[name]`, `ci(..)` → `(..)[...name]`.
  const marker = paramType.slice(2);
  return paramType.startsWith("ci") ? `${marker}[...${paramName}]` : `${marker}[${paramName}]`;
}

/**
 * Inverse of `createSegmentRequestKeyPartFromFolderName`; null for a malformed
 * part. `_not-found` decodes to the folder `_not-found` (Next.js gives the
 * `/_not-found` segment the same part).
 */
export function parseSegmentRequestKeyPart(part: string): string | null {
  if (part.startsWith("$")) {
    const separator = part.indexOf("$", 1);
    if (separator === -1) return null;
    const paramType = part.slice(1, separator);
    if (!SEGMENT_PARAM_TYPES.has(paramType)) return null;
    const paramName = decodeSegmentKeyValue(part.slice(separator + 1));
    if (paramName === null || paramName === "") return null;
    return folderNameForParam(paramName, paramType as SegmentParamType);
  }
  if (part.startsWith("@")) {
    const slotName = decodeSegmentKeyValue(part.slice(1));
    return slotName === null || slotName === "" ? null : "@" + slotName;
  }
  if (part === "") return null;
  return decodeSegmentKeyValue(part);
}

/**
 * A vinext tree path (`/`, `/[teamSlug]/(domains)/settings`, slot folders
 * included as `@name`) as a segment request key (`''`,
 * `/$d$teamSlug/!KGRvbWFpbnMp/settings`).
 */
export function encodeTreePathAsSegmentRequestKey(treePath: string): string {
  let key = ROOT_SEGMENT_REQUEST_KEY;
  for (const folderName of treePath.split("/")) {
    if (folderName === "") continue;
    key += "/" + createSegmentRequestKeyPartFromFolderName(folderName);
  }
  return key;
}

/** Inverse of `encodeTreePathAsSegmentRequestKey`; null for a malformed key. */
export function decodeSegmentRequestKeyAsTreePath(requestKey: string): string | null {
  if (requestKey === ROOT_SEGMENT_REQUEST_KEY) return "/";
  if (!requestKey.startsWith("/")) return null;
  const folderNames: string[] = [];
  for (const part of requestKey.slice(1).split("/")) {
    const folderName = parseSegmentRequestKeyPart(part);
    if (folderName === null) return null;
    folderNames.push(folderName);
  }
  return "/" + folderNames.join("/");
}

export type SegmentPrefetchTarget =
  | { kind: "tree" }
  | { kind: "full" }
  | { kind: "head" }
  | { kind: "segment"; requestKey: string };

/** The `Next-Router-Segment-Prefetch` header value for a request key. */
export function toSegmentPrefetchHeader(requestKey: string): string {
  return requestKey === ROOT_SEGMENT_REQUEST_KEY ? INDEX_SEGMENT_REQUEST_KEY : requestKey;
}

/**
 * Read a `Next-Router-Segment-Prefetch` header value. Null when the value is
 * not a key Next.js could send (no leading slash, or a part that does not
 * decode).
 */
export function parseSegmentPrefetchHeader(header: string): SegmentPrefetchTarget | null {
  if (header === TREE_SEGMENT_REQUEST_KEY) return { kind: "tree" };
  if (header === FULL_SEGMENT_REQUEST_KEY) return { kind: "full" };
  if (header === HEAD_SEGMENT_REQUEST_KEY) return { kind: "head" };
  if (header === INDEX_SEGMENT_REQUEST_KEY) {
    return { kind: "segment", requestKey: ROOT_SEGMENT_REQUEST_KEY };
  }
  // The root segment's key is empty, but its header is `/_index`
  // (segment-value-encoding.ts, convertSegmentPathToStaticExportFilename):
  // an empty header is none Next.js sends.
  if (header === ROOT_SEGMENT_REQUEST_KEY) return null;
  return decodeSegmentRequestKeyAsTreePath(header) === null
    ? null
    : { kind: "segment", requestKey: header };
}
