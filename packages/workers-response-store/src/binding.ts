import { WorkerEntrypoint } from "cloudflare:workers";

import {
  deriveCachePolicy,
  edgeCacheControl,
  failedRegenerationWindow,
  representationAge,
} from "./cache-policy";
import { IsolateNegativeCache } from "./isolate-negative-cache";
import { MAX_R2_CAS_ATTEMPTS, isRetryableR2Error, waitBeforeR2Retry } from "./r2-concurrency";
import type {
  CacheMetadataStub,
  PurgeReservation,
  RefreshedRevision,
  TombstoneDrainResult,
} from "./metadata-do";

type RevalidatorDescriptor = {
  id: string;
  args: SerializableValue[];
};

export type SerializableValue =
  | null
  | boolean
  | number
  | string
  | SerializableValue[]
  | { [key: string]: SerializableValue };

export type ResponseStorePutOptions = {
  /** @internal Collapse overlapping framework writes for the same cache key. */
  coalesce?: boolean;
  /**
   * @internal The revision a stale read or a miss returned
   * (`X-Workers-Response-Store-Revision`) that this write refreshes or fills. While another
   * write of that revision is published and fresh, and the key hasn't been invalidated or
   * purged since, the write is dropped instead of replacing (and purging) it, and returns
   * `{ backingStoreUpdated: false, edgePurgeAccepted: false }`. A value that isn't a
   * non-negative integer is ignored.
   */
  replacesRevision?: number;
  /**
   * @internal With `replacesRevision`: tags the caller checks itself when reading (soft
   * tags), and the `getTagExpiration()` of those tags that the stale read saw. Once they
   * have expired since, the write isn't dropped. A malformed value leaves an ordinary write.
   */
  replacesTagExpiration?: { tags: string[]; expiration: number };
  revalidator?: RevalidatorDescriptor;
  purgeExisting?: boolean;
  /**
   * What a read does once the entry is past its stale-while-revalidate window.
   * `"regenerate"` (the default) waits for the revalidator. `"miss"` returns a
   * Response Store miss so the caller regenerates the value itself; `refresh()`
   * still regenerates the entry through its revalidator.
   */
  expiryBehavior?: ExpiryBehavior;
};

export type ExpiryBehavior = "regenerate" | "miss";

export type ResponseStoreRefreshOptions = {
  tags?: string[];
  pathPrefixes?: string[];
};

export type ResponseStoreInvalidateOptions = ResponseStoreRefreshOptions & {
  /**
   * Seconds after the invalidation when matching entries stop being served
   * stale. Without it, entries keep their stored stale-while-revalidate window.
   */
  expire?: number;
};

export type ResponseStorePurgeOptions = ResponseStoreRefreshOptions & {
  purgeEverything?: boolean;
};

export type ResponseStoreMutationResult = {
  backingStoreUpdated: boolean;
  edgePurgeAccepted: boolean;
};

export type RevalidationReason = "swr" | "expired" | "missing" | "manual";

export type RevalidationInput = {
  request: Request;
  id: string;
  args: SerializableValue[];
  reason: RevalidationReason;
};

export type WorkersResponseStore = {
  fetch(request: Request): Promise<Response>;
  /** @internal Return the latest purge timestamp for framework-managed cache tags. */
  getTagExpiration(tags: string[]): Promise<number>;
  put(
    request: Request,
    response: Response,
    options?: ResponseStorePutOptions,
  ): Promise<ResponseStoreMutationResult>;
  refresh(options: ResponseStoreRefreshOptions): Promise<ResponseStoreMutationResult>;
  invalidate(options: ResponseStoreInvalidateOptions): Promise<ResponseStoreMutationResult>;
  purge(options: ResponseStorePurgeOptions): Promise<ResponseStoreMutationResult>;
};

type EntryMetadata = {
  objectKey: string;
  statusText: string;
  responseHeaders: [string, string][];
  freshUntil: number;
  swrUntil: number;
  revalidator: RevalidatorDescriptor | null;
  expiryBehavior: ExpiryBehavior;
  cacheTags: string[];
};

export type CandidateMetadata = EntryMetadata & {
  fenceTags: string[];
  /** When the response's generation started (`GENERATED_AT_HEADER`). */
  generatedAt?: number;
};

export type StoredEntry = EntryMetadata & {
  keyHash: string;
  cacheKey: string;
  activeRevision: number;
  latestRevision: number;
  /** Set on entries read from R2, whose metadata records only whether a revalidator exists. */
  hasRevalidator?: boolean;
};

export type RefreshCandidate = Pick<
  StoredEntry,
  "keyHash" | "cacheKey" | "activeRevision" | "latestRevision"
> &
  (
    | { hasRevalidator: boolean; revalidator?: never }
    | { hasRevalidator?: never; revalidator: RevalidatorDescriptor | null }
  );

export type PurgedEntry = {
  keyHash: string;
  cacheKey: string;
  objectKey: string;
  revision: number;
  /** Invalidate rather than purge the edge response: the entry was marked stale. */
  edgeInvalidate?: boolean;
};

export type RevalidationService = {
  regenerate(input: RevalidationInput): Promise<Response>;
};

type CacheKey = {
  cacheKey: string;
  keyHash: string;
};

type WriteReservation = CacheKey & {
  claimId?: string;
  fenceTags: string[];
  objectKey: string;
  r2ObjectAbsent?: boolean;
  revision: number;
};

type StoreResult = {
  edgePurgeRequired: boolean;
  published: boolean;
  entry: StoredEntry | null;
  response?: Response;
  /** The revision a published refresh replaced. */
  replacedRevision?: number;
  /** When the published response's generation started, if the write said. */
  generatedAt?: number;
  /** When it was published, on this isolate's clock. */
  publishedAt?: number;
  /** The metadata DO published it stale, or expired. */
  publishedStale?: true;
  /** When its own cache policy, derived on this isolate's clock, made it stale. */
  policyFreshUntil?: number;
};

type PublicationResult = {
  edgePurgeRequired: boolean;
  entry: StoredEntry | null;
  published: boolean;
  publishedStale?: true;
};

type EdgeCacheOperation = "purge" | "invalidate";

class R2PublicationError extends Error {
  constructor(cause: unknown) {
    super("R2 response publication failed", { cause });
  }
}

export type WorkersResponseStoreEnv = {
  CACHE_BODIES: R2Bucket;
  CACHE_METADATA: DurableObjectNamespace<undefined>;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
  WORKERS_RESPONSE_STORE_E2E_EDGE_PURGE_MODE?: "disabled";
};

export type WorkersResponseStoreProps = {
  versionId?: string;
  locationHint?: ResponseStoreLocationHint;
  purgeBatchWindow?: number;
  revalidator?: RevalidationService;
  shards?: number;
};

export type ResponseStoreLocationHint = DurableObjectLocationHint;

const RESPONSE_STORE_LOCATION_HINTS = {
  afr: true,
  apac: true,
  "apac-ne": true,
  "apac-se": true,
  eeur: true,
  enam: true,
  me: true,
  oc: true,
  sam: true,
  weur: true,
  wnam: true,
} satisfies Record<ResponseStoreLocationHint, true>;

export function validateResponseStoreLocationHint(
  locationHint: unknown,
): ResponseStoreLocationHint | undefined {
  if (
    locationHint !== undefined &&
    (typeof locationHint !== "string" ||
      !Object.hasOwn(RESPONSE_STORE_LOCATION_HINTS, locationHint))
  ) {
    throw new TypeError("Workers Response Store locationHint is not supported by Cloudflare");
  }
  return locationHint as ResponseStoreLocationHint | undefined;
}

export type ResponseStoreServiceProps = Pick<WorkersResponseStoreProps, "locationHint">;

export type ResponseStoreServiceInvocation = {
  versionId: string;
  revalidator: RevalidationService;
  locationHint?: ResponseStoreLocationHint;
  purgeBatchWindow?: number;
  shards?: number;
};

type ResponseStoreBindingFactory = WorkersResponseStore &
  ((options: { props: WorkersResponseStoreProps }) => WorkersResponseStore);

export type ResponseStoreExecutionContext = Pick<ExecutionContext, "exports">;

export function getWorkersResponseStore(
  ctx: ResponseStoreExecutionContext,
  props: WorkersResponseStoreProps = {},
): WorkersResponseStore {
  const binding = Reflect.get(ctx.exports, "ResponseStoreBinding") as
    | ResponseStoreBindingFactory
    | undefined;
  if (typeof binding !== "function") {
    throw new Error("The ResponseStoreBinding entrypoint is not exported");
  }
  return binding({ props });
}

// An entrypoint method that returns another RPC call's result object as is ends as canceled
// (client disconnected) in Workers analytics, although its caller receives the result. The
// entrypoints that forward a mutation answer a copy.
export function copyMutationResult({
  backingStoreUpdated,
  edgePurgeAccepted,
}: ResponseStoreMutationResult): ResponseStoreMutationResult {
  return { backingStoreUpdated, edgePurgeAccepted };
}

export class ResponseStoreService extends WorkerEntrypoint<
  WorkersResponseStoreEnv,
  ResponseStoreServiceProps
> {
  private getStore(invocation: ResponseStoreServiceInvocation): WorkersResponseStore {
    return getWorkersResponseStore(this.ctx, {
      ...this.ctx.props,
      ...invocation,
    });
  }

  read(request: Request, invocation: ResponseStoreServiceInvocation): Promise<Response> {
    return this.getStore(invocation).fetch(request);
  }

  getTagExpiration(tags: string[], invocation: ResponseStoreServiceInvocation): Promise<number> {
    return this.getStore(invocation).getTagExpiration(tags);
  }

  async put(
    request: Request,
    response: Response,
    options: ResponseStorePutOptions,
    invocation: ResponseStoreServiceInvocation,
  ): Promise<ResponseStoreMutationResult> {
    return copyMutationResult(await this.getStore(invocation).put(request, response, options));
  }

  async refresh(
    options: ResponseStoreRefreshOptions,
    invocation: ResponseStoreServiceInvocation,
  ): Promise<ResponseStoreMutationResult> {
    return copyMutationResult(await this.getStore(invocation).refresh(options));
  }

  async invalidate(
    options: ResponseStoreInvalidateOptions,
    invocation: ResponseStoreServiceInvocation,
  ): Promise<ResponseStoreMutationResult> {
    return copyMutationResult(await this.getStore(invocation).invalidate(options));
  }

  async purge(
    options: ResponseStorePurgeOptions,
    invocation: ResponseStoreServiceInvocation,
  ): Promise<ResponseStoreMutationResult> {
    return copyMutationResult(await this.getStore(invocation).purge(options));
  }
}

export type ResponseStoreServiceBinding = Pick<
  ResponseStoreService,
  "read" | "getTagExpiration" | "put" | "refresh" | "invalidate" | "purge"
>;

const MISS_HEADERS = {
  "Cache-Control": "no-store",
  "Content-Type": "text/plain; charset=utf-8",
  "X-Workers-Response-Store": "MISS",
};

// A miss carries the revision it read, 0 for none, so a write filling it can pass it as
// `replacesRevision`.
function missResponse(revision?: number): Response {
  return new Response("Workers Response Store miss", {
    status: 404,
    headers:
      revision === undefined
        ? MISS_HEADERS
        : { ...MISS_HEADERS, "X-Workers-Response-Store-Revision": String(revision) },
  });
}

const ENTITY_TAG = String.raw`(?:W/)?"[\x21\x23-\x7e\x80-\xff]*"`;
const CURRENT_ENTITY_TAG = new RegExp(`^${ENTITY_TAG}$`);
// A list may hold empty members (RFC 9110 5.6.1.2).
const ENTITY_TAG_LIST = new RegExp(
  `^[ \\t,]*${ENTITY_TAG}(?:[ \\t]*,[ \\t,]*${ENTITY_TAG})*[ \\t,]*$`,
);
const OPAQUE_TAG = /"([^"]*)"/g;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
// IMF-fixdate and the obsolete RFC 850 and asctime formats (RFC 9110 5.6.7).
const HTTP_DATES = [
  /^(?<weekday>Mon|Tue|Wed|Thu|Fri|Sat|Sun), (?<day>\d{2}) (?<month>[A-Z][a-z]{2}) (?<year>\d{4}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/,
  /^(?<weekday>Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (?<day>\d{2})-(?<month>[A-Z][a-z]{2})-(?<year>\d{2}) (?<time>\d{2}:\d{2}:\d{2}) GMT$/,
  /^(?<weekday>Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?<month>[A-Z][a-z]{2}) (?<day>[ \d]\d) (?<time>\d{2}:\d{2}:\d{2}) (?<year>\d{4})$/,
];

function parseHttpDate(value: string | null): number {
  const groups = HTTP_DATES.map((format) => format.exec(value ?? "")?.groups).find(Boolean);
  if (!groups) return Number.NaN;
  const month = MONTHS.indexOf(groups.month);
  const day = Number(groups.day);
  const [hours, minutes, seconds] = groups.time.split(":").map(Number);
  let year = Number(groups.year);
  // RFC 850's two-digit year is the latest one whose date is not more than 50 years ahead.
  if (groups.year.length === 2) {
    const now = new Date();
    year += now.getUTCFullYear() - (now.getUTCFullYear() % 100);
    const limit = new Date(now);
    limit.setUTCFullYear(now.getUTCFullYear() + 50);
    if (Date.UTC(year, month, day, hours, minutes, seconds) > limit.getTime()) year -= 100;
  }
  // A leap second (60) is valid: check the calendar without it, then place it inside the
  // preceding second, so it stays before the next minute.
  const date = new Date(Date.UTC(year, month, day, hours, minutes, Math.min(seconds, 59)));
  // Impossible dates and times, and the wrong weekday, are invalid rather than rolled over.
  // HTTP-date years are 1900 or later (RFC 5322 3.3); Date.UTC maps 0-99 to 1900-1999.
  return month >= 0 &&
    year >= 1900 &&
    seconds <= 60 &&
    date.getUTCDate() === day &&
    date.getUTCHours() === hours &&
    date.getUTCMinutes() === minutes &&
    date.toUTCString().startsWith(groups.weekday.slice(0, 3))
    ? date.getTime() + (seconds === 60 ? 999 : 0)
    : Number.NaN;
}

// Whether a revalidation's validators match the response the store would send, so Cloudflare
// needs a 304 to keep its copy: a 200 repeating the cached ETag doesn't reliably replace it.
// https://developers.cloudflare.com/cache/concepts/revalidation/#origin-requirements-for-revalidation
// If-None-Match uses the weak comparison and, when present, decides alone (RFC 9110 13.1.2-3).
// Preconditions only apply to a 2xx response (RFC 9110 13.2.1), and a malformed validator
// leaves the response unchanged.
function isNotModified(request: Request, response: Response): boolean {
  if (response.status < 200 || response.status > 299) return false;
  const ifNoneMatch = request.headers.get("If-None-Match");
  if (ifNoneMatch !== null) {
    // Optional whitespace is only SP and HTAB (RFC 9110 5.6.3).
    if (/^[ \t]*\*[ \t]*$/.test(ifNoneMatch)) return true;
    const etag = response.headers.get("ETag") ?? "";
    if (!CURRENT_ENTITY_TAG.test(etag) || !ENTITY_TAG_LIST.test(ifNoneMatch)) return false;
    const [, current] = [...etag.matchAll(OPAQUE_TAG)][0];
    return [...ifNoneMatch.matchAll(OPAQUE_TAG)].some(([, tag]) => tag === current);
  }
  const ifModifiedSince = parseHttpDate(request.headers.get("If-Modified-Since"));
  const lastModified = parseHttpDate(response.headers.get("Last-Modified"));
  return Number.isFinite(ifModifiedSince) && Number.isFinite(lastModified)
    ? lastModified <= ifModifiedSince
    : false;
}

function notModifiedResponse(response: Response): Response {
  void response.body?.cancel().catch(() => {});
  const headers = new Headers(response.headers);
  // Content-Digest covers the message content, which a 304 has none of (RFC 9530 2).
  for (const name of [
    "Content-Digest",
    "Content-Encoding",
    "Content-Length",
    "Content-Range",
    "Content-Type",
    "Transfer-Encoding",
  ]) {
    headers.delete(name);
  }
  return new Response(null, { status: 304, statusText: "Not Modified", headers });
}

const BACKGROUND_REVALIDATION_LEASE_MS = 30_000;
const CACHE_PURGE_BATCH_SIZE = 100;
const PURGE_TOMBSTONE_BATCH_SIZE = 400;
const REFRESH_CONCURRENCY = 6;
const ISOLATE_MISS_CACHE_CAPACITY = 1_024;
const ISOLATE_MISS_CACHE_TTL_MS = 1_000;
const MAX_CACHE_TAG_HEADER_BYTES = 16 * 1024;
const R2_CUSTOM_METADATA_SAFE_BYTES = 7 * 1024;
const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const AGE_BASIS_HEADER = "X-Workers-Response-Store-Age-Basis";
/**
 * @internal When a response's generation started (ms since epoch), on a put or a
 * revalidator's response. Like Next.js "use cache", the entry is published stale if its
 * tags were invalidated after that, and expired if they were purged, or an `expire` deadline
 * passed, after it. Its freshness and stale-while-revalidate windows also count from then.
 * A value that isn't a positive finite number is ignored, a fractional one is rounded down,
 * and one in the future, e.g. from a skewed clock, counts as when the Store received it. It
 * isn't stored.
 */
const GENERATED_AT_HEADER = "X-Workers-Response-Store-Generated-At";

function generatedAtFromResponse(response: Response): number | undefined {
  const value = Math.floor(Number(response.headers.get(GENERATED_AT_HEADER) ?? undefined));
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, Date.now()) : undefined;
}
const STORAGE_LAYOUT_VERSION = "r2-v2";
const pendingPuts = new Map<string, Promise<StoreResult>>();
const pendingR2Reads = new Map<string, Promise<boolean>>();
const entryReads = new IsolateNegativeCache<string>(
  ISOLATE_MISS_CACHE_CAPACITY,
  ISOLATE_MISS_CACHE_TTL_MS,
);

export function validateResponseStorePurgeBatchWindow(
  purgeBatchWindow: number | undefined,
): number | undefined {
  if (
    purgeBatchWindow !== undefined &&
    (!Number.isSafeInteger(purgeBatchWindow) || purgeBatchWindow <= 0)
  ) {
    throw new TypeError("Workers Response Store purgeBatchWindow must be a positive integer");
  }
  return purgeBatchWindow;
}

export function validateResponseStoreShards(shards: number | undefined): number | undefined {
  if (shards !== undefined && (!Number.isSafeInteger(shards) || shards <= 1)) {
    throw new TypeError("Workers Response Store shards must be an integer greater than 1");
  }
  return shards;
}

function* batches<T>(values: readonly T[], size: number): Generator<T[], void> {
  for (let offset = 0; offset < values.length; offset += size) {
    yield values.slice(offset, offset + size);
  }
}

async function settleWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  const results = Array.from<PromiseSettledResult<R>>({ length: values.length });
  let nextIndex = 0;

  async function worker(): Promise<void> {
    while (nextIndex < values.length) {
      const index = nextIndex++;
      try {
        results[index] = { status: "fulfilled", value: await operation(values[index]) };
      } catch (reason) {
        results[index] = { status: "rejected", reason };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, () => worker()));
  return results;
}

function metadataInteger(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) {
    return undefined;
  }

  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function metadataJson(value: string | undefined): unknown {
  if (value === undefined) return undefined;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function isHeaderEntries(value: unknown): value is [string, string][] {
  return (
    Array.isArray(value) &&
    value.every(
      (entry) =>
        Array.isArray(entry) &&
        entry.length === 2 &&
        entry.every((item) => typeof item === "string"),
    )
  );
}

function customMetadataSize(metadata: Record<string, string>): number {
  const encoder = new TextEncoder();
  return Object.entries(metadata).reduce(
    (size, [key, value]) =>
      size + encoder.encode(key).byteLength + encoder.encode(value).byteLength,
    0,
  );
}

async function readBodyPrefix(
  body: ReadableStream<Uint8Array>,
  prefixLength: number,
): Promise<{ prefix: Uint8Array; remainder: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (length < prefixLength) {
      const { done, value } = await reader.read();
      if (done) {
        throw new Error("R2 response metadata prefix is incomplete");
      }
      chunks.push(value);
      length += value.byteLength;
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  }

  const buffered = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    buffered.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const leftover = buffered.subarray(prefixLength);
  return {
    prefix: buffered.subarray(0, prefixLength),
    remainder: new ReadableStream<Uint8Array>({
      start(controller) {
        if (leftover.byteLength) controller.enqueue(leftover);
      },
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    }),
  };
}

function hasRevalidator(entry: StoredEntry): boolean {
  return entry.hasRevalidator ?? entry.revalidator !== null;
}

function purgeTagForEntry(entry: Pick<StoredEntry, "keyHash">): string {
  return `runtime-cache-${entry.keyHash}`;
}

function cacheTagHeader(entry: Pick<StoredEntry, "keyHash" | "cacheTags">): string {
  const requiredTag = purgeTagForEntry(entry);
  const tags = [requiredTag];
  const seen = new Set([requiredTag.toLowerCase()]);
  let headerLength = requiredTag.length;

  for (const tag of entry.cacheTags) {
    const normalized = tag.toLowerCase();
    if (!/^[!-~]+$/.test(tag) || tag.includes(",") || seen.has(normalized)) {
      continue;
    }

    const addedLength = tag.length + 1;
    if (headerLength + addedLength > MAX_CACHE_TAG_HEADER_BYTES) {
      continue;
    }

    tags.push(tag);
    seen.add(normalized);
    headerLength += addedLength;
  }

  return tags.join(",");
}

function cacheTagsFromResponse(response: Response): string[] {
  return [
    ...new Set(
      (response.headers.get("Cache-Tag") ?? "")
        .split(",")
        .map((tag) => tag.trim())
        .filter(Boolean),
    ),
  ];
}

export class ResponseStoreBinding extends WorkerEntrypoint<
  WorkersResponseStoreEnv,
  WorkersResponseStoreProps
> {
  private readonly shardCount = validateResponseStoreShards(this.ctx.props?.shards) ?? 1;
  private readonly purgeBatchWindowMs = (() => {
    const seconds = validateResponseStorePurgeBatchWindow(this.ctx.props?.purgeBatchWindow);
    return seconds === undefined ? undefined : seconds * 1000;
  })();

  /** With `purgeBatchWindow`, when the metadata DO sends edge work queued now. */
  private edgeFlushAt(): number | undefined {
    return this.purgeBatchWindowMs === undefined ? undefined : Date.now() + this.purgeBatchWindowMs;
  }

  /**
   * Purge the edge copy a put replaced. With `purgeBatchWindow`, queue the purge for the
   * metadata DO to send with the rest of the window's edge work instead; a failed queue sends it
   * now.
   */
  private async purgeReplacedEdgeCopy(
    metadata: CacheMetadataStub,
    entry: StoredEntry,
  ): Promise<boolean> {
    const edgeFlushAt = this.edgeFlushAt();
    if (edgeFlushAt === undefined) return this.updateEdgeCacheByTags([purgeTagForEntry(entry)]);
    let scheduled: boolean;
    try {
      scheduled = await metadata.queueEdgePurge(entry.keyHash, entry.activeRevision, edgeFlushAt);
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "Workers Response Store edge purge could not be queued",
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return this.updateEdgeCacheByTags([purgeTagForEntry(entry)]);
    }
    if (scheduled) return true;
    // The purge is queued, but no alarm will send it.
    if (!(await this.updateEdgeCacheByTags([purgeTagForEntry(entry)]))) return false;
    await metadata
      .markTombstonesEdgePurged([
        {
          keyHash: entry.keyHash,
          cacheKey: entry.cacheKey,
          objectKey: "",
          revision: entry.activeRevision,
        },
      ])
      // Left unmarked, the next flush sends it again.
      .catch(() => {});
    return true;
  }

  private getVersionId(): string {
    const versionId = this.ctx.props?.versionId ?? this.env.CF_VERSION_METADATA?.id;
    if (!versionId) {
      throw new Error("Workers Response Store requires a version_metadata binding");
    }

    return versionId;
  }

  private getMetadataShard(index: number): CacheMetadataStub {
    const locationHint = this.ctx.props?.locationHint;
    const shards = this.shardCount;
    const versionId = this.getVersionId();
    const layoutName = `${versionId}:${STORAGE_LAYOUT_VERSION}`;
    const name = shards === 1 ? layoutName : `${layoutName}:metadata-shard:${index}-of-${shards}`;

    return this.env.CACHE_METADATA.getByName(
      name,
      locationHint ? { locationHint } : undefined,
    ) as CacheMetadataStub;
  }

  private getMetadata(keyHash: string): CacheMetadataStub {
    const shards = this.shardCount;
    const index = shards === 1 ? 0 : Number.parseInt(keyHash.slice(0, 8), 16) % shards;
    return this.getMetadataShard(index);
  }

  private getMetadataShards(): CacheMetadataStub[] {
    return Array.from({ length: this.shardCount }, (_, index) => this.getMetadataShard(index));
  }

  private entryReadKey(keyHash: string): string {
    return `${this.getVersionId()}:${this.shardCount}:${keyHash}`;
  }

  private invalidateEntryRead(keyHash: string): void {
    const key = this.entryReadKey(keyHash);
    entryReads.delete(key);
    pendingR2Reads.delete(key);
  }

  private getTagMetadata(tags: string[]): CacheMetadataStub {
    const shards = this.shardCount;
    if (shards === 1) return this.getMetadataShard(0);

    // Invalidations are replicated to every shard. Pick a stable replica per
    // tag set so soft-tag reads do not all converge on shard 0.
    let hash = 0x811c9dc5;
    const normalized = [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))]
      .sort()
      .join("\0");
    for (let index = 0; index < normalized.length; index++) {
      hash = Math.imul(hash ^ normalized.charCodeAt(index), 0x01000193);
    }
    return this.getMetadataShard((hash >>> 0) % shards);
  }

  private async deriveCacheKey(request: Request): Promise<CacheKey> {
    if (request.method !== "GET") {
      throw new TypeError("Workers Response Store keys must be GET requests");
    }

    const url = new URL(request.url);
    const cacheKey = `${url.pathname}${url.search}`;
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(cacheKey));
    const keyHash = [...new Uint8Array(digest)]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");

    return { cacheKey, keyHash };
  }

  /**
   * `purge` deletes matching edge responses. `invalidate` marks them stale so
   * Workers Cache keeps serving them while it refetches from this binding in
   * the background.
   */
  private async updateEdgeCache(
    options: CachePurgeOptions,
    operation: EdgeCacheOperation = "purge",
  ): Promise<boolean> {
    if (this.env.WORKERS_RESPONSE_STORE_E2E_EDGE_PURGE_MODE === "disabled") {
      return false;
    }
    const cache = this.ctx.cache;
    if (!cache) {
      console.error(
        JSON.stringify({
          message: `Workers Response Store cache ${operation} is unavailable`,
          reason: "ctx.cache is absent",
        }),
      );
      return false;
    }

    try {
      // Local Miniflare does not implement invalidate() yet, so fall back to a
      // hard purge there.
      const result =
        operation === "invalidate" && typeof cache.invalidate === "function"
          ? await cache.invalidate(options)
          : await cache.purge(options);
      if (!result.success) {
        throw new Error(
          result.errors.map(({ code, message }) => `${code}: ${message}`).join(", ") ||
            `Workers Response Store cache ${operation} was rejected`,
        );
      }
      return true;
    } catch (error) {
      console.error(
        JSON.stringify({
          message: `Workers Response Store cache ${operation} failed`,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      return false;
    }
  }

  private async updateEdgeCacheByTags(
    tags: string[],
    operation: EdgeCacheOperation = "purge",
  ): Promise<boolean> {
    let accepted = true;

    for (const batch of batches(tags, CACHE_PURGE_BATCH_SIZE)) {
      if (!(await this.updateEdgeCache({ tags: batch }, operation))) {
        accepted = false;
      }
    }

    return accepted;
  }

  /**
   * Update drained entries' edge responses, and return the entries whose request was accepted, so
   * a retry sends only the rest. Stale entries with a revalidator are invalidated, so Workers Cache
   * keeps serving them while it refetches. Tombstones are purged, as are stale entries the Store
   * cannot regenerate, so their next read reaches R2 and sees `BLOB-STALE`.
   */
  async purgeR2TombstoneEdges(entries: PurgedEntry[]): Promise<PurgedEntry[]> {
    const accepted = await Promise.all([
      this.updateEntryEdges(entries.filter((entry) => !entry.edgeInvalidate)),
      this.updateEntryEdges(
        entries.filter((entry) => entry.edgeInvalidate),
        "invalidate",
      ),
    ]);
    return accepted.flat();
  }

  private async updateEntryEdges(
    entries: PurgedEntry[],
    operation: EdgeCacheOperation = "purge",
  ): Promise<PurgedEntry[]> {
    const accepted: PurgedEntry[] = [];
    for (const batch of batches(entries, CACHE_PURGE_BATCH_SIZE)) {
      if (await this.updateEdgeCache({ tags: batch.map(purgeTagForEntry) }, operation)) {
        accepted.push(...batch);
      }
    }
    return accepted;
  }

  private async purgePendingEdgeEntries(
    metadata: CacheMetadataStub,
    tombstoneSequence: number,
  ): Promise<boolean> {
    for (;;) {
      const entries = await metadata.listPendingEdgePurges(
        PURGE_TOMBSTONE_BATCH_SIZE,
        tombstoneSequence,
      );
      if (!entries.length) return true;
      const accepted = await this.purgeR2TombstoneEdges(entries);
      if (accepted.length) await metadata.markTombstonesEdgePurged(accepted);
      if (accepted.length < entries.length) return false;
    }
  }

  private objectKeyRoot(): string {
    const shards = this.shardCount;
    return [
      "runtime-cache",
      this.getVersionId(),
      STORAGE_LAYOUT_VERSION,
      ...(shards === 1 ? [] : [`shards-${shards}`]),
    ].join("/");
  }

  private objectKeyPrefix(keyHash: string): string {
    return `${this.objectKeyRoot()}/${keyHash}`;
  }

  private r2ObjectKey(keyHash: string): string {
    return `${this.objectKeyPrefix(keyHash)}/active`;
  }

  private entryFromR2Metadata(
    keyHash: string,
    cacheKey: string,
    object: R2Object | null,
  ): StoredEntry | null {
    const metadata = object?.customMetadata;
    if (!metadata || metadata.tombstoned === "1") return null;

    const latestRevision = metadataInteger(metadata.latestRevision);
    const freshUntil = metadataInteger(metadata.freshUntil);
    const swrUntil = metadataInteger(metadata.swrUntil);
    const responseMetadataBytes = metadataInteger(metadata.responseMetadataBytes);
    const responseHeaders = metadataJson(metadata.responseHeaders);
    const hasResponseMetadataPrefix =
      responseMetadataBytes !== undefined &&
      responseMetadataBytes > 0 &&
      responseMetadataBytes <= object.size;
    if (
      latestRevision === undefined ||
      freshUntil === undefined ||
      swrUntil === undefined ||
      (!hasResponseMetadataPrefix &&
        (typeof metadata.statusText !== "string" || !isHeaderEntries(responseHeaders)))
    ) {
      return null;
    }

    return {
      keyHash,
      cacheKey,
      objectKey: this.r2ObjectKey(keyHash),
      statusText: hasResponseMetadataPrefix ? "" : metadata.statusText!,
      responseHeaders: hasResponseMetadataPrefix ? [] : (responseHeaders as [string, string][]),
      freshUntil,
      swrUntil,
      revalidator: null,
      hasRevalidator: metadata.noRevalidator !== "1",
      expiryBehavior: metadata.expiryBehavior === "miss" ? "miss" : "regenerate",
      cacheTags: [],
      activeRevision: latestRevision,
      latestRevision,
    };
  }

  private async readR2Metadata(cacheKey: CacheKey): Promise<{
    entry: StoredEntry | null;
    missRevision?: number;
    object?: R2ObjectBody;
  }> {
    const object = await this.env.CACHE_BODIES.get(this.r2ObjectKey(cacheKey.keyHash));
    const entry = this.entryFromR2Metadata(cacheKey.keyHash, cacheKey.cacheKey, object);
    if (!entry && object) {
      await object.body.cancel();
    }
    // Only a read of R2 knows the revision it missed: none, or a tombstone's.
    const missRevision = !object
      ? 0
      : !entry && object.customMetadata?.tombstoned === "1"
        ? metadataInteger(object.customMetadata.latestRevision)
        : undefined;
    return {
      entry,
      ...(!entry && missRevision !== undefined ? { missRevision } : {}),
      ...(entry && object ? { object } : {}),
    };
  }

  private async readR2MetadataCached(cacheKey: CacheKey): Promise<{
    entry: StoredEntry | null;
    missRevision?: number;
    object?: R2ObjectBody;
  }> {
    const readKey = this.entryReadKey(cacheKey.keyHash);
    if (entryReads.has(readKey)) return { entry: null };

    const existing = pendingR2Reads.get(readKey);
    if (existing && !(await existing)) return { entry: null };

    const read = this.readR2Metadata(cacheKey);
    if (existing) return read;

    let pending!: Promise<boolean>;
    pending = read.then(
      ({ entry }) => {
        if (!entry && pendingR2Reads.get(readKey) === pending) {
          entryReads.add(readKey);
        }
        return entry !== null;
      },
      () => true,
    );
    pendingR2Reads.set(readKey, pending);
    // Later reads of this key await the pending read. workerd drops a canceled
    // call's I/O, so keep this call alive until the read is cleared from the map.
    let cleared!: () => void;
    this.ctx.waitUntil(
      new Promise<void>((resolve) => {
        cleared = resolve;
      }),
    );
    try {
      return await read;
    } finally {
      if (pendingR2Reads.get(readKey) === pending) pendingR2Reads.delete(readKey);
      cleared();
    }
  }

  private async writeR2Revision(
    objectKey: string,
    revision: number,
    body: ArrayBuffer | Uint8Array | Blob,
    customMetadata: Record<string, string>,
    expectedEtag?: string | null,
  ): Promise<boolean> {
    let etag: string | null | undefined = expectedEtag;
    let failure: Error | undefined;

    // A conditional PUT can lose to another revision between HEAD and PUT, and R2 rate-limits
    // concurrent writes of one key. Back off and retry against the winner's ETag, but never spin
    // indefinitely under load.
    for (let attempt = 0; attempt < MAX_R2_CAS_ATTEMPTS; attempt++) {
      if (attempt > 0) await waitBeforeR2Retry(attempt);
      try {
        if (etag === undefined) {
          const current = await this.env.CACHE_BODIES.head(objectKey);
          const currentRevision = metadataInteger(current?.customMetadata?.latestRevision);
          // A PUT whose response was lost can still have landed: its own revision means published.
          if (currentRevision !== undefined && currentRevision >= revision) {
            return currentRevision === revision;
          }
          etag = current?.etag ?? null;
        }

        const stored = await this.env.CACHE_BODIES.put(objectKey, body, {
          onlyIf: etag === null ? { etagDoesNotMatch: "*" } : { etagMatches: etag },
          customMetadata,
        });
        if (stored) return true;
        failure = undefined;
      } catch (error) {
        if (!isRetryableR2Error(error)) throw error;
        failure = error;
      }
      etag = undefined;
    }

    const current = await this.env.CACHE_BODIES.head(objectKey);
    const currentRevision = metadataInteger(current?.customMetadata?.latestRevision);
    if (currentRevision !== undefined && currentRevision >= revision) {
      return currentRevision === revision;
    }
    throw (
      failure ?? new Error(`R2 revision ${revision} could not be published after concurrent writes`)
    );
  }

  private async writeR2Response(
    entry: StoredEntry,
    body: ArrayBuffer,
    status: number,
    createdAt: number,
    initialAge: number,
    expectedEtag?: string | null,
  ): Promise<boolean> {
    this.invalidateEntryRead(entry.keyHash);
    try {
      const responseHeaders = JSON.stringify(entry.responseHeaders);
      let storedBody: ArrayBuffer | Uint8Array | Blob = body;
      let customMetadata: Record<string, string> = {
        status: String(status),
        createdAt: String(createdAt),
        initialAge: String(initialAge),
        statusText: entry.statusText,
        responseHeaders,
        freshUntil: String(entry.freshUntil),
        swrUntil: String(entry.swrUntil),
        latestRevision: String(entry.activeRevision),
        ...(entry.expiryBehavior === "miss" ? { expiryBehavior: "miss" } : {}),
        ...(hasRevalidator(entry) ? {} : { noRevalidator: "1" }),
      };
      if (customMetadataSize(customMetadata) > R2_CUSTOM_METADATA_SAFE_BYTES) {
        const responseMetadata = new TextEncoder().encode(
          JSON.stringify({ statusText: entry.statusText, responseHeaders: entry.responseHeaders }),
        );
        storedBody = new Blob([responseMetadata, body]);
        customMetadata = {
          status: String(status),
          createdAt: String(createdAt),
          initialAge: String(initialAge),
          responseMetadataBytes: String(responseMetadata.byteLength),
          freshUntil: String(entry.freshUntil),
          swrUntil: String(entry.swrUntil),
          latestRevision: String(entry.activeRevision),
          ...(entry.expiryBehavior === "miss" ? { expiryBehavior: "miss" } : {}),
          ...(hasRevalidator(entry) ? {} : { noRevalidator: "1" }),
        };
      }
      return await this.writeR2Revision(
        this.r2ObjectKey(entry.keyHash),
        entry.activeRevision,
        storedBody,
        customMetadata,
        expectedEtag,
      );
    } finally {
      this.invalidateEntryRead(entry.keyHash);
    }
  }

  private readableEntry(entry: StoredEntry | null): StoredEntry | null {
    return entry ? { ...entry, cacheTags: [], objectKey: this.r2ObjectKey(entry.keyHash) } : entry;
  }

  private async reserveWrite(
    metadata: CacheMetadataStub,
    cacheKey: CacheKey,
    cacheTags: string[],
  ): Promise<WriteReservation> {
    const reservation = await metadata.reserveWrite(
      cacheKey.keyHash,
      cacheKey.cacheKey,
      this.objectKeyPrefix(cacheKey.keyHash),
      Date.now(),
    );
    return { ...cacheKey, fenceTags: cacheTags, ...reservation };
  }

  private logCleanupFailure(objectKey: string, error: unknown): void {
    console.error(
      JSON.stringify({
        message: "Workers Response Store R2 cleanup failed",
        objectKey,
        error: error instanceof Error ? error.message : String(error),
      }),
    );
  }

  private async releaseFailedWrite(
    metadata: CacheMetadataStub,
    write: Pick<WriteReservation, "claimId" | "keyHash" | "objectKey">,
  ): Promise<void> {
    await metadata
      .releaseWrite(write.keyHash, write.objectKey, write.claimId)
      .catch((error) => this.logCleanupFailure(write.objectKey, error));
  }

  private createStoredResponse(
    entry: StoredEntry,
    body: BodyInit | null,
    status: number,
    createdAt: number,
    initialAge: number,
    now = Date.now(),
  ): Response {
    const headers = new Headers(entry.responseHeaders);
    // Workers Cache echoes this as If-None-Match when it revalidates. A revision
    // validator also distinguishes writes that share Last-Modified's second.
    if (!headers.has("ETag")) {
      headers.set("ETag", `W/"${encodeURIComponent(entry.objectKey)}:${entry.activeRevision}"`);
    }
    headers.set(AGE_BASIS_HEADER, `${createdAt}:${initialAge}`);
    headers.set("Age", String(representationAge(createdAt, initialAge, now)));
    headers.set(
      "Cloudflare-CDN-Cache-Control",
      edgeCacheControl(entry.freshUntil, entry.swrUntil, now, hasRevalidator(entry)),
    );
    headers.set("Cache-Tag", cacheTagHeader(entry));
    headers.set("X-Workers-Response-Store", now < entry.freshUntil ? "BLOB-FRESH" : "BLOB-STALE");
    headers.set("X-Workers-Response-Store-Revision", String(entry.activeRevision));
    headers.set("X-Workers-Response-Store-Binding-Invocation", crypto.randomUUID());

    return new Response(body, {
      status,
      statusText: entry.statusText,
      headers,
    });
  }

  private async readStoredResponse(
    entry: StoredEntry,
    now = Date.now(),
    prefetchedObject?: R2ObjectBody,
  ): Promise<Response | null> {
    const object = prefetchedObject ?? (await this.env.CACHE_BODIES.get(entry.objectKey));
    if (!object) {
      return null;
    }

    const status = metadataInteger(object.customMetadata?.status);
    const createdAt = metadataInteger(object.customMetadata?.createdAt);
    const initialAge = metadataInteger(object.customMetadata?.initialAge);
    if (
      status === undefined ||
      status < 200 ||
      status > 599 ||
      createdAt === undefined ||
      initialAge === undefined
    ) {
      await object.body.cancel();
      return null;
    }

    let storedEntry = entry;
    let storedBody = object.body;
    const responseMetadataBytes = metadataInteger(object.customMetadata?.responseMetadataBytes);
    if (responseMetadataBytes !== undefined) {
      try {
        const { prefix, remainder } = await readBodyPrefix(storedBody, responseMetadataBytes);
        const responseMetadata = metadataJson(new TextDecoder().decode(prefix));
        if (
          typeof responseMetadata !== "object" ||
          responseMetadata === null ||
          !("statusText" in responseMetadata) ||
          typeof responseMetadata.statusText !== "string" ||
          !("responseHeaders" in responseMetadata) ||
          !isHeaderEntries(responseMetadata.responseHeaders)
        ) {
          await remainder.cancel();
          return null;
        }
        storedEntry = {
          ...entry,
          statusText: responseMetadata.statusText,
          responseHeaders: responseMetadata.responseHeaders,
        };
        storedBody = remainder;
      } catch {
        await storedBody.cancel().catch(() => {});
        return null;
      }
    }

    const body = NULL_BODY_STATUSES.has(status) ? null : storedBody;
    if (!body) await storedBody.cancel();
    return this.createStoredResponse(storedEntry, body, status, createdAt, initialAge, now);
  }

  private async storeResponse(
    metadata: CacheMetadataStub,
    request: Request,
    response: Response,
    revalidator: ResponseStorePutOptions["revalidator"],
    expiryBehavior: ExpiryBehavior,
    reservation?: WriteReservation,
    cacheTags = cacheTagsFromResponse(response),
    expectedR2Etag?: string | null,
    replaces?: RefreshedRevision,
    // A put's own, read when it was admitted.
    generatedAt = generatedAtFromResponse(response),
  ): Promise<StoreResult> {
    const cacheKey = reservation ?? (await this.deriveCacheKey(request));
    const write = reservation ?? (await this.reserveWrite(metadata, cacheKey, cacheTags));
    const { keyHash, objectKey: reservationObjectKey, revision } = write;

    let publication: PublicationResult;
    let publishedAt: number;
    let body: ArrayBuffer;
    let policy: ReturnType<typeof deriveCachePolicy>;
    try {
      const now = Date.now();
      policy = deriveCachePolicy(response.headers, now, generatedAt);
      const responseHeaders = [...response.headers].filter(([name]) => {
        const lower = name.toLowerCase();
        return (
          lower !== "age" &&
          lower !== "cache-tag" &&
          lower !== "cf-cache-status" &&
          lower !== "content-length" &&
          lower !== GENERATED_AT_HEADER.toLowerCase()
        );
      });
      const candidate: CandidateMetadata = {
        fenceTags: [...new Set([...write.fenceTags, ...cacheTags])],
        objectKey: this.r2ObjectKey(keyHash),
        statusText: response.statusText,
        responseHeaders,
        freshUntil: policy.freshUntil,
        swrUntil: policy.swrUntil,
        revalidator: revalidator ?? null,
        expiryBehavior,
        cacheTags,
        ...(generatedAt !== undefined ? { generatedAt } : {}),
      };

      // RPC-transferred Response streams do not retain the fixed-length marker
      // required by R2's single-part put API. Materialise only in the cache
      // Worker; bodies are never stored in the metadata Durable Object.
      body = response.body ? await response.arrayBuffer() : new ArrayBuffer(0);
      publication = await metadata.publish(
        keyHash,
        revision,
        candidate,
        write.claimId,
        reservationObjectKey,
        replaces,
      );
      publishedAt = Date.now();
    } catch (error) {
      await this.releaseFailedWrite(metadata, write);
      throw error;
    }

    if (!publication.published) {
      return {
        edgePurgeRequired: false,
        published: false,
        entry: this.readableEntry(publication.entry),
      };
    }

    let stored = false;
    if (publication.entry) {
      try {
        stored = await this.writeR2Response(
          publication.entry,
          body,
          response.status,
          policy.createdAt,
          policy.initialAge,
          expectedR2Etag !== undefined ? expectedR2Etag : write.r2ObjectAbsent ? null : undefined,
        );
      } catch (error) {
        const edgeFlushAt = this.edgeFlushAt();
        const reconciliation = await metadata
          .invalidatePublishedRevision(
            publication.entry.keyHash,
            publication.entry.activeRevision,
            edgeFlushAt,
          )
          .catch((reconciliationError): TombstoneDrainResult => ({
            failures: [
              reconciliationError instanceof Error
                ? reconciliationError.message
                : String(reconciliationError),
            ],
            pending: [],
            purged: [],
          }));
        const reconciliationFailures = reconciliation.failures.map((failure) => new Error(failure));
        // With `purgeBatchWindow`, the metadata DO purges the edge with the window's batch.
        if (reconciliation.purged.length && !reconciliation.edgeFlushScheduled) {
          try {
            if (await this.updateEdgeCacheByTags(reconciliation.purged.map(purgeTagForEntry))) {
              await metadata.markTombstonesEdgePurged(reconciliation.purged);
            }
          } catch (reconciliationError) {
            reconciliationFailures.push(
              reconciliationError instanceof Error
                ? reconciliationError
                : new Error(String(reconciliationError)),
            );
          }
        }
        if (reconciliationFailures.length) {
          const failure = new AggregateError(
            [error, ...reconciliationFailures],
            "R2 response publication and reconciliation failed",
          );
          if (reconciliation.pending.length) throw new R2PublicationError(failure);
          throw failure;
        }
        if (reconciliation.pending.length) throw new R2PublicationError(error);
        throw error;
      }
    }

    const entry = this.readableEntry(publication.entry);
    return {
      edgePurgeRequired: publication.edgePurgeRequired,
      published: true,
      entry,
      ...(replaces ? { replacedRevision: replaces.revision } : {}),
      ...(generatedAt !== undefined ? { generatedAt } : {}),
      publishedAt,
      ...(publication.publishedStale ? { publishedStale: true } : {}),
      policyFreshUntil: policy.freshUntil,
      ...(stored && entry
        ? {
            response: this.createStoredResponse(
              entry,
              NULL_BODY_STATUSES.has(response.status) ? null : body,
              response.status,
              policy.createdAt,
              policy.initialAge,
            ),
          }
        : {}),
    };
  }

  /**
   * After a regeneration fails, keep serving the entry it was replacing and delay the next
   * attempt, as Next.js's `ResponseCache.handleRevalidate` does with `retainPreviousCacheEntry`
   * (packages/next/src/server/response-cache/index.ts): the metadata DO re-stores it fresh for
   * its `revalidate` clamped to 3-30 s. The caller still throws the regeneration's error, so a
   * read that waited for it fails, as in Next.js. A regeneration of an entry whose body R2 no
   * longer holds (`missing`) has nothing to re-store, and neither has an entry whose policy
   * forbids reuse; their reservation is only released, so the next read regenerates again.
   */
  private async retainFailedRegeneration(
    metadata: CacheMetadataStub,
    entry: StoredEntry,
    reason: RevalidationReason,
    write: WriteReservation,
  ): Promise<void> {
    const window =
      reason === "missing" ? null : failedRegenerationWindow(new Headers(entry.responseHeaders));
    if (!window) {
      await this.releaseFailedWrite(metadata, write);
      return;
    }
    try {
      await metadata.retainFailedRegeneration(
        write.keyHash,
        entry.activeRevision,
        write.revision,
        write.objectKey,
        window,
        write.claimId,
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "Workers Response Store could not re-store a failed regeneration's entry",
          cacheKey: entry.cacheKey,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      // A re-store that committed before its R2 rewrite failed already released the write.
      await this.releaseFailedWrite(metadata, write);
    }
  }

  /**
   * Serves an entry whose R2 rewrite is still queued, such as a failed regeneration's re-store
   * whose R2 write failed and waits for the alarm's retry. R2 still holds the body under the
   * revision the rewrite copies (`sourceRevision`, or a rewrite of it since), with older
   * freshness; the metadata's freshness is the entry's, so the response carries it, and a read
   * past the R2 copy's stale window doesn't regenerate during the re-store's retry window. Once
   * that window ends, the read starts a background regeneration of the metadata's revision.
   * Returns null when R2 holds a different response by now.
   */
  private async serveAheadOfR2Rewrite(
    metadata: CacheMetadataStub,
    entry: StoredEntry,
    sourceRevision: number,
    now: number,
  ): Promise<Response | null> {
    const readable = this.readableEntry(entry)!;
    const object = await this.env.CACHE_BODIES.get(readable.objectKey);
    const revision = metadataInteger(object?.customMetadata?.latestRevision);
    if (
      !object ||
      object.customMetadata?.tombstoned === "1" ||
      revision === undefined ||
      revision < sourceRevision ||
      revision > entry.activeRevision
    ) {
      await object?.body.cancel().catch(() => {});
      return null;
    }
    const response = await this.readStoredResponse(readable, now, object);
    if (response && now >= entry.freshUntil) {
      this.ctx.waitUntil(this.revalidateEntryInBackground(metadata, readable, object.etag));
    }
    return response;
  }

  private async regenerateEntry(
    metadata: CacheMetadataStub,
    entry: StoredEntry,
    reason: RevalidationReason,
    reservation?: WriteReservation,
    expectedR2Etag?: string | null,
  ): Promise<StoreResult> {
    if (!entry.revalidator) {
      throw new Error("Cache entry has no configured revalidator");
    }

    const cacheRequest = new Request(`https://runtime-cache.invalid${entry.cacheKey}`);
    const writeReservation =
      reservation ??
      (await this.reserveWrite(
        metadata,
        { cacheKey: entry.cacheKey, keyHash: entry.keyHash },
        entry.cacheTags,
      ));

    let response: Response;
    try {
      const origin =
        this.ctx.props?.revalidator ??
        (Reflect.get(this.ctx.exports, "ResponseStoreRevalidator") as
          | RevalidationService
          | undefined);
      if (typeof origin?.regenerate !== "function") {
        throw new Error("The ResponseStoreRevalidator entrypoint is unavailable");
      }
      const regenerated = await origin.regenerate({
        request: cacheRequest,
        id: entry.revalidator.id,
        args: entry.revalidator.args,
        reason,
      });
      // A revalidator may stream its response, so a render can still fail partway through the
      // body. Buffer it here, before anything is published, so that failure re-stores the entry
      // too. storeResponse() buffers the body for R2 anyway.
      const body = regenerated.body ? await regenerated.arrayBuffer() : null;
      response = new Response(body, {
        status: regenerated.status,
        statusText: regenerated.statusText,
        headers: regenerated.headers,
      });
    } catch (error) {
      await this.retainFailedRegeneration(metadata, entry, reason, writeReservation);
      throw error;
    }

    return this.storeResponse(
      metadata,
      cacheRequest,
      response,
      entry.revalidator,
      entry.expiryBehavior,
      writeReservation,
      undefined,
      expectedR2Etag,
    );
  }

  private async revalidateEntry(
    metadata: CacheMetadataStub,
    entry: StoredEntry,
    expectedR2Etag?: string | null,
  ): Promise<StoreResult | null> {
    const claim = await metadata.claimRevalidation(
      entry.keyHash,
      entry.activeRevision,
      entry.cacheKey,
      this.objectKeyPrefix(entry.keyHash),
      Date.now(),
      BACKGROUND_REVALIDATION_LEASE_MS,
    );
    if (!claim) {
      return null;
    }

    return this.regenerateEntry(
      metadata,
      claim.entry,
      "swr",
      {
        cacheKey: claim.entry.cacheKey,
        claimId: claim.claimId,
        fenceTags: claim.entry.cacheTags,
        keyHash: claim.entry.keyHash,
        objectKey: claim.objectKey,
        revision: claim.revision,
      },
      expectedR2Etag,
    );
  }

  private async revalidateEntryInBackground(
    metadata: CacheMetadataStub,
    entry: StoredEntry,
    expectedR2Etag?: string | null,
  ): Promise<void> {
    try {
      await this.revalidateEntry(metadata, entry, expectedR2Etag);
    } catch (error) {
      console.error(
        JSON.stringify({
          message: "Workers Response Store SWR regeneration failed",
          cacheKey: entry.cacheKey,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
    }
  }

  async fetch(request: Request): Promise<Response> {
    const cacheKey = await this.deriveCacheKey(request);
    const { keyHash } = cacheKey;
    const r2Read = await this.readR2MetadataCached(cacheKey);
    const entry = r2Read.entry;
    const expectedR2Etag = r2Read.object?.etag;
    if (!entry) {
      return missResponse(r2Read.missRevision);
    }

    const now = Date.now();
    // Workers Cache already owns stale serving for conditional revalidations
    // (both background SWR and blocking expiry). Return its fresh replacement
    // instead of starting another SWR cycle. A fresh R2 revision can still fill
    // the edge immediately; unconditional reads retain the stale fast path.
    // An entry without a revalidator is served stale until its writer replaces it.
    const revalidateStale =
      hasRevalidator(entry) &&
      now >= entry.freshUntil &&
      (request.headers.has("If-None-Match") || request.headers.has("If-Modified-Since"));
    if (now < entry.swrUntil && !revalidateStale) {
      const stored = await this.readStoredResponse(entry, now, r2Read?.object);
      if (stored) {
        if (now < entry.freshUntil || !hasRevalidator(entry)) {
          return stored;
        }

        this.ctx.waitUntil(
          Promise.resolve().then(async () => {
            const metadata = this.getMetadata(keyHash);
            await this.revalidateEntryInBackground(metadata, entry, expectedR2Etag);
          }),
        );
        return stored;
      }
    }

    await r2Read?.object?.body.cancel().catch(() => {});
    // The writer asked for a miss instead of a regeneration once the entry expires.
    if (now >= entry.swrUntil && entry.expiryBehavior === "miss") {
      return missResponse(entry.activeRevision);
    }
    const metadata = this.getMetadata(keyHash);
    let regenerated: StoreResult;
    let lostClaim = false;
    if (revalidateStale && now < entry.swrUntil) {
      const result = await this.revalidateEntry(metadata, entry, expectedR2Etag);
      // Another cache location or an unconditional stale read owns the claim, or a claim
      // that expired mid-render lost to its replacement. Answer with the committed entry,
      // read again below: the replacement once it is published, else the stale entry,
      // which Workers Cache keeps serving and revalidates on its next request, as it does
      // after an error, without the Worker throwing for every revalidation that loses.
      lostClaim = !result?.published;
      regenerated = result?.published
        ? result
        : { edgePurgeRequired: false, published: false, entry };
    } else {
      const expired = now >= entry.swrUntil;
      let regeneration = await metadata.reserveRegeneration(
        keyHash,
        cacheKey.cacheKey,
        this.objectKeyPrefix(keyHash),
        now,
        undefined,
        undefined,
        // An expired R2 entry can be behind the metadata: a failed regeneration's re-store
        // whose R2 rewrite waits for the alarm's retry.
        expired ? entry.activeRevision : undefined,
      );
      if (!regeneration) {
        return missResponse();
      }
      if (regeneration.pendingRewriteSource !== undefined) {
        const served = await this.serveAheadOfR2Rewrite(
          metadata,
          regeneration.entry,
          regeneration.pendingRewriteSource,
          now,
        );
        if (served) return served;
        // R2 holds a newer write than the metadata did: regenerate only the entry the
        // metadata holds now, if it is still that one.
        regeneration = await metadata.reserveRegeneration(
          keyHash,
          cacheKey.cacheKey,
          this.objectKeyPrefix(keyHash),
          now,
          regeneration.entry.activeRevision,
          regeneration.entry.latestRevision,
        );
        if (!regeneration) {
          return missResponse();
        }
      }
      regenerated = await this.regenerateEntry(
        metadata,
        regeneration.entry,
        now >= entry.swrUntil ? "expired" : "missing",
        regeneration.reservation
          ? {
              ...cacheKey,
              fenceTags: regeneration.entry.cacheTags,
              ...regeneration.reservation,
            }
          : undefined,
        expectedR2Etag,
      );
    }
    if (!regenerated.entry) {
      throw new Error("Regeneration was superseded and no active entry remains");
    }

    let response = regenerated.response;
    if (!response) {
      const winner = await this.readR2Metadata(cacheKey);
      const readAt = Date.now();
      // A lost claim never serves an entry past its stale window, e.g. after a long render or
      // an `invalidate({ expire: 0 })`: Workers Cache keeps its copy, as for any failure.
      if (winner.entry && (!lostClaim || readAt < winner.entry.swrUntil)) {
        response =
          (await this.readStoredResponse(winner.entry, readAt, winner.object)) ?? undefined;
      } else {
        await winner.object?.body.cancel().catch(() => {});
      }
    }
    if (!response) {
      if (lostClaim) {
        throw new Error("Cache entry revalidation is already in progress or was superseded");
      }
      throw new Error("The committed cache body is unavailable");
    }
    // A lost claim answers with the revision Workers Cache already holds until the replacement
    // is published.
    if (lostClaim && isNotModified(request, response)) {
      return notModifiedResponse(response);
    }

    return response;
  }

  getTagExpiration(tags: string[]): Promise<number> {
    return this.getTagMetadata(tags).getTagExpiration(tags);
  }

  async put(
    request: Request,
    response: Response,
    options: ResponseStorePutOptions = {},
  ): Promise<ResponseStoreMutationResult> {
    // Read on admission, so any later wait counts towards the response's age.
    const generatedAt = generatedAtFromResponse(response);
    const cacheKey = await this.deriveCacheKey(request);
    const { keyHash } = cacheKey;
    const metadata = this.getMetadata(keyHash);
    const cacheTags = cacheTagsFromResponse(response);
    const pendingPutKey = `${this.getVersionId()}:${this.shardCount}:${keyHash}:${Boolean(options.purgeExisting)}`;
    const tagExpiration = options.replacesTagExpiration;
    const validTagExpiration =
      tagExpiration === undefined ||
      (Array.isArray(tagExpiration?.tags) &&
        tagExpiration.tags.every((tag) => typeof tag === "string") &&
        Number.isFinite(tagExpiration.expiration));
    const replacesRevision =
      Number.isSafeInteger(options.replacesRevision) &&
      options.replacesRevision! >= 0 &&
      validTagExpiration
        ? options.replacesRevision
        : undefined;
    const replaces: RefreshedRevision | undefined =
      replacesRevision === undefined
        ? undefined
        : {
            revision: replacesRevision,
            ...(tagExpiration
              ? { tags: tagExpiration.tags, tagExpiration: tagExpiration.expiration }
              : {}),
          };
    let reservation: WriteReservation | undefined;
    if (options.coalesce) {
      for (;;) {
        const pending = pendingPuts.get(pendingPutKey);
        if (!pending) break;
        reservation ??= await this.reserveWrite(metadata, cacheKey, cacheTags);
        let result: StoreResult | undefined;
        try {
          result = await pending;
        } catch (error) {
          // Preserve this response as the fallback when the leading write fails.
          if (error instanceof R2PublicationError && reservation) {
            const replacement = await metadata.replaceFailedWrite(
              keyHash,
              cacheKey.cacheKey,
              this.objectKeyPrefix(keyHash),
              reservation.objectKey,
              cacheTags,
              Date.now(),
            );
            reservation = replacement
              ? { ...cacheKey, fenceTags: cacheTags, ...replacement }
              : undefined;
          }
          if (pendingPuts.get(pendingPutKey) === pending) {
            pendingPuts.delete(pendingPutKey);
          }
          if (error instanceof R2PublicationError && !reservation) {
            void response.body?.cancel().catch(() => {});
            return { backingStoreUpdated: false, edgePurgeAccepted: false };
          }
          continue;
        }
        if (result?.published && result.entry) {
          // A leader no newer than the revision this refresh read, e.g. one published before
          // an invalidate(), can't stand in for it. Behind another refresh of that revision,
          // only the metadata DO knows whether the key was invalidated since: it drops a
          // duplicate before any R2 call. Any other leader stands in, as for any coalesced write.
          if (
            replaces !== undefined &&
            (result.entry.activeRevision <= replaces.revision ||
              result.replacedRevision === replaces.revision)
          ) {
            break;
          }
          // A leader that is stale can't stand in for a write generated after it. The metadata
          // DO's publication says whether it landed stale, by its own clock. One that went stale
          // since, e.g. while its edge purge ran, did so by its cache policy, derived in this
          // isolate (pending puts are per isolate), so on this clock. A write without
          // `generatedAt` is dated at publication; two such writes coalesce as before.
          if (
            (result.publishedStale ||
              (result.policyFreshUntil ?? Number.POSITIVE_INFINITY) <= Date.now()) &&
            (generatedAt !== undefined || result.generatedAt !== undefined) &&
            (generatedAt ?? Number.POSITIVE_INFINITY) >
              (result.generatedAt ?? result.publishedAt ?? Number.POSITIVE_INFINITY)
          ) {
            break;
          }
          const objectKey = reservation.objectKey;
          await metadata
            .finishPendingObjects([objectKey])
            .catch((error) => this.logCleanupFailure(objectKey, error));
          void response.body?.cancel().catch(() => {});
          return {
            backingStoreUpdated: true,
            edgePurgeAccepted:
              options.purgeExisting && result.edgePurgeRequired
                ? await this.purgeReplacedEdgeCopy(metadata, result.entry)
                : true,
          };
        }
        if (pendingPuts.get(pendingPutKey) === pending) {
          pendingPuts.delete(pendingPutKey);
        }
      }
    }

    const write = (async (): Promise<StoreResult> => {
      reservation ??= await this.reserveWrite(metadata, cacheKey, cacheTags);
      return this.storeResponse(
        metadata,
        request,
        response,
        options.revalidator,
        options.expiryBehavior === "miss" ? "miss" : "regenerate",
        reservation,
        cacheTags,
        undefined,
        replaces,
        generatedAt,
      );
    })();
    let cleared = () => {};
    if (options.coalesce) {
      pendingPuts.set(pendingPutKey, write);
      // Later coalesced puts of this key await the write, and treat a published
      // one as their own. workerd drops a canceled call's I/O, so keep this call
      // alive until the write is cleared from the map.
      this.ctx.waitUntil(
        new Promise<void>((resolve) => {
          cleared = resolve;
        }),
      );
    }
    try {
      const result = await write;
      if (!result.published || !result.entry) {
        return { backingStoreUpdated: false, edgePurgeAccepted: false };
      }
      return {
        backingStoreUpdated: true,
        edgePurgeAccepted:
          options.purgeExisting && result.edgePurgeRequired
            ? await this.purgeReplacedEdgeCopy(metadata, result.entry)
            : true,
      };
    } finally {
      if (options.coalesce && pendingPuts.get(pendingPutKey) === write) {
        pendingPuts.delete(pendingPutKey);
      }
      cleared();
    }
  }

  async refresh(options: ResponseStoreRefreshOptions): Promise<ResponseStoreMutationResult> {
    if (!options.tags?.length && !options.pathPrefixes?.length) {
      throw new TypeError("refresh() requires tags or pathPrefixes");
    }

    const reserved = await Promise.allSettled(
      this.getMetadataShards().map(async (metadata) => ({
        candidates: await metadata.findRefreshCandidates(options, "reservation"),
        metadata,
      })),
    );
    const failures: unknown[] = reserved.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    const groups = reserved.flatMap((result) =>
      result.status === "fulfilled" ? [result.value] : [],
    );
    const candidates = groups.flatMap(({ candidates, metadata }) =>
      candidates.map((entry) => ({ entry, metadata })),
    );
    if (candidates.length === 0) {
      if (failures.length) {
        throw new AggregateError(failures, "One or more cache entries failed to refresh");
      }
      return { backingStoreUpdated: false, edgePurgeAccepted: false };
    }

    const settled = await settleWithConcurrency(
      candidates,
      REFRESH_CONCURRENCY,
      async ({ entry, metadata }) => {
        const hasRevalidator =
          "hasRevalidator" in entry ? entry.hasRevalidator : entry.revalidator !== null;
        if (!hasRevalidator) {
          throw new Error("Cache entry has no configured revalidator");
        }
        const regeneration = await metadata.reserveRegeneration(
          entry.keyHash,
          entry.cacheKey,
          this.objectKeyPrefix(entry.keyHash),
          Date.now(),
          entry.activeRevision,
          entry.latestRevision,
        );
        if (!regeneration?.reservation) return null;

        const result = await this.regenerateEntry(metadata, regeneration.entry, "manual", {
          cacheKey: regeneration.entry.cacheKey,
          fenceTags: regeneration.entry.cacheTags,
          keyHash: regeneration.entry.keyHash,
          ...regeneration.reservation,
        });
        return result.published ? result.entry : null;
      },
    );

    const refreshed: StoredEntry[] = [];
    for (const result of settled) {
      if (result.status === "rejected") {
        failures.push(result.reason);
      } else if (result.value) {
        refreshed.push(result.value);
      }
    }

    // Refresh is stale-while-revalidate: R2 already holds the new revisions,
    // so let Workers Cache keep serving the prior responses while it refills.
    const edgePurgeAccepted = refreshed.length
      ? await this.updateEdgeCacheByTags(
          refreshed.map((entry) => purgeTagForEntry(entry)),
          "invalidate",
        )
      : false;

    if (failures.length) {
      throw new AggregateError(failures, "One or more cache entries failed to refresh");
    }

    return {
      backingStoreUpdated: refreshed.length === candidates.length,
      edgePurgeAccepted,
    };
  }

  /**
   * Marks matching entries stale. Reads keep serving them within their
   * stale-while-revalidate window (capped by `expire`) while the next read
   * regenerates them, instead of `refresh()` regenerating every match now.
   */
  async invalidate(options: ResponseStoreInvalidateOptions): Promise<ResponseStoreMutationResult> {
    if (!options.tags?.length && !options.pathPrefixes?.length) {
      throw new TypeError("invalidate() requires tags or pathPrefixes");
    }
    if (
      options.expire !== undefined &&
      !(typeof options.expire === "number" && options.expire >= 0)
    ) {
      throw new TypeError("invalidate() expire must be a non-negative number of seconds");
    }

    const invalidatedAt = Date.now();
    const expiresAt =
      options.expire === undefined || !Number.isFinite(options.expire)
        ? undefined
        : invalidatedAt + Math.ceil(options.expire * 1000);
    const selectors = { tags: options.tags, pathPrefixes: options.pathPrefixes };
    const edgeFlushAt = this.edgeFlushAt();
    const { failures, reservations } = await this.drainReservations(
      await Promise.allSettled(
        this.getMetadataShards().map((metadata) =>
          metadata.invalidateMatching(selectors, invalidatedAt, expiresAt, edgeFlushAt),
        ),
      ),
    );
    const edgePurgeAccepted = await this.updatePendingEdges(reservations, failures);

    if (failures.length) {
      throw new AggregateError(failures, "One or more metadata shards failed to invalidate");
    }

    return {
      backingStoreUpdated: reservations.some(({ reservation }) => reservation.backingStoreUpdated),
      edgePurgeAccepted,
    };
  }

  /** Write each shard's queued R2 tombstones and stale rewrites in bounded batches. */
  private async drainReservations(settled: PromiseSettledResult<PurgeReservation>[]): Promise<{
    failures: unknown[];
    reservations: { metadata: CacheMetadataStub; reservation: PurgeReservation }[];
  }> {
    const failures: unknown[] = settled.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    const reservations = settled.flatMap((result, index) =>
      result.status === "fulfilled"
        ? [{ metadata: this.getMetadataShard(index), reservation: result.value }]
        : [],
    );
    for (const { metadata, reservation } of reservations) {
      const batchCount = Math.ceil(reservation.pendingTombstones / PURGE_TOMBSTONE_BATCH_SIZE);
      let cursor: string | undefined;
      for (let batch = 0; batch < batchCount; batch++) {
        try {
          const drained = await metadata.drainPendingTombstones(
            PURGE_TOMBSTONE_BATCH_SIZE,
            undefined,
            cursor,
            reservation.tombstoneSequence,
          );
          cursor = drained.cursor;
          failures.push(...drained.failures.map((failure) => new Error(failure)));
        } catch (error) {
          failures.push(error);
        }
      }
    }
    return { failures, reservations };
  }

  /**
   * Update the edge responses of drained entries, collecting failures. With `purgeBatchWindow`, a
   * metadata DO that scheduled its alarm sends its own with the window's batch instead.
   */
  private async updatePendingEdges(
    reservations: { metadata: CacheMetadataStub; reservation: PurgeReservation }[],
    failures: unknown[],
  ): Promise<boolean> {
    let edgePurgeAccepted = true;
    const acknowledged = await Promise.allSettled(
      reservations
        .filter(
          ({ reservation }) => reservation.pendingTombstones > 0 && !reservation.edgeFlushScheduled,
        )
        .map(({ metadata, reservation }) =>
          this.purgePendingEdgeEntries(metadata, reservation.tombstoneSequence),
        ),
    );
    for (const result of acknowledged) {
      if (result.status === "rejected") {
        failures.push(result.reason);
      } else if (!result.value) {
        edgePurgeAccepted = false;
      }
    }
    return edgePurgeAccepted;
  }

  async purge(options: ResponseStorePurgeOptions): Promise<ResponseStoreMutationResult> {
    if (!options.purgeEverything && !options.tags?.length && !options.pathPrefixes?.length) {
      throw new TypeError("purge() requires tags, pathPrefixes, or purgeEverything");
    }

    const invalidatedAt = Date.now();
    // A purge of everything is one edge request, so it isn't queued.
    const edgeFlushAt = options.purgeEverything ? undefined : this.edgeFlushAt();
    const { failures, reservations } = await this.drainReservations(
      await Promise.allSettled(
        this.getMetadataShards().map((metadata) =>
          metadata.purgeMatching(options, invalidatedAt, edgeFlushAt),
        ),
      ),
    );
    let edgePurgeAccepted = true;

    if (options.purgeEverything && failures.length === 0) {
      try {
        edgePurgeAccepted = await this.updateEdgeCache({ purgeEverything: true });
        if (edgePurgeAccepted) {
          const acknowledged = await Promise.allSettled(
            reservations.map(({ metadata, reservation }) =>
              metadata.markTombstonesEdgePurgedThrough(reservation.tombstoneSequence),
            ),
          );
          for (const result of acknowledged) {
            if (result.status === "rejected") failures.push(result.reason);
          }
        }
      } catch (error) {
        edgePurgeAccepted = false;
        failures.push(error);
      }
    } else {
      edgePurgeAccepted =
        (await this.updatePendingEdges(reservations, failures)) && !options.purgeEverything;
    }

    if (failures.length) {
      throw new AggregateError(failures, "One or more metadata shards failed to purge");
    }

    return {
      backingStoreUpdated: reservations.some(
        ({ reservation }) => reservation.backingStoreUpdated || reservation.pendingTombstones > 0,
      ),
      edgePurgeAccepted,
    };
  }
}
