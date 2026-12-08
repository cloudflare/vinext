import type {
  CacheHandlerValue,
  CachedAppPageValue,
  CachedPagesValue,
  CachedRedirectValue,
  CachedRouteValue,
  IncrementalCacheValue,
} from "vinext/shims/cache-handler";
import type {
  CdnCacheAdapter,
  CdnCacheableHeaderInput,
  CdnResponseHeaders,
} from "vinext/shims/cdn-cache";
import { DefaultCdnCacheAdapter } from "vinext/shims/cdn-cache";
import { getHeadersContext } from "vinext/shims/headers";
import { getRequestExecutionContext } from "vinext/shims/request-context";
import { getRequestContext, isInsideUnifiedScope } from "vinext/shims/unified-request-context";
import type { StaticAssetsAdapterOptions } from "./static-assets-adapter.js";
import {
  STATIC_ASSET_CACHE_PATH,
  type StaticAssetCacheIndex,
  type StaticAssetCacheMetadata,
} from "./static-assets-adapter.shared.js";

type AssetFetcher = {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
};

// The Assets binding serves by pathname and ignores the host, but Workers
// metrics group asset requests by it. A fixed placeholder host made these
// internal reads hide the site's real asset traffic in the dashboard (#5161),
// so a read names the host of the request it serves. Outside a request scope
// (or for a Host that is not a bare authority) the reads keep a reserved
// `.invalid` host that can never be mistaken for a real one.
const OUT_OF_REQUEST_ASSET_ORIGIN = "https://vinext.invalid";

function assetReadOrigin(): string {
  // App Router renders carry a headers context; a Pages render, which has
  // none, records its request's host on the request context instead.
  const host =
    getHeadersContext()?.headers.get("host") ??
    (isInsideUnifiedScope() ? getRequestContext().requestHost : null);
  if (!host) return OUT_OF_REQUEST_ASSET_ORIGIN;
  try {
    const url = new URL(`https://${host}`);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
      return OUT_OF_REQUEST_ASSET_ORIGIN;
    }
    return url.origin;
  } catch {
    return OUT_OF_REQUEST_ASSET_ORIGIN;
  }
}

async function cacheAssetId(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isMetadata(value: unknown): value is StaticAssetCacheMetadata {
  return (
    value !== null &&
    typeof value === "object" &&
    "kind" in value &&
    (value.kind === "html" ||
      value.kind === "rsc" ||
      value.kind === "route" ||
      value.kind === "pages" ||
      value.kind === "redirect" ||
      value.kind === "not-found") &&
    "lastModified" in value &&
    typeof value.lastModified === "number"
  );
}

/**
 * Split an `rsc` entry's file into its payload and the segment responses the
 * build packed after it. Null when the ranges don't fit the file: the index
 * and the file disagree, so neither is trusted.
 */
function unpackSegments(
  file: ArrayBuffer,
  segments: StaticAssetCacheMetadata["segments"],
): { rscData: ArrayBuffer; segmentData?: Record<string, ArrayBuffer> } | null {
  if (segments === undefined) return { rscData: file };
  const fits = (start: unknown, end: unknown): start is number =>
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    (start as number) >= 0 &&
    (start as number) <= (end as number) &&
    (end as number) <= file.byteLength;
  if (
    segments === null ||
    typeof segments !== "object" ||
    !fits(0, segments.rscByteLength) ||
    segments.ranges === null ||
    typeof segments.ranges !== "object"
  ) {
    return null;
  }
  const segmentData: Record<string, ArrayBuffer> = {};
  for (const [key, range] of Object.entries(segments.ranges)) {
    if (!Array.isArray(range) || !fits(range[0], range[1])) return null;
    segmentData[key] = file.slice(range[0], range[1]);
  }
  return { rscData: file.slice(0, segments.rscByteLength), segmentData };
}

async function readPostponed(response: Response | undefined): Promise<string | undefined> {
  if (!response) return undefined;
  if (response.ok) return response.text();
  void response.body?.cancel().catch(() => {});
  return undefined;
}

export class StaticAssetsCacheAdapter implements CdnCacheAdapter {
  readonly hasPrerenderedPages = true;
  readonly ownsBackgroundRevalidation = false;
  private index: StaticAssetCacheIndex | null | undefined;
  // A pending fetch belongs to the request that started it, and Workers never
  // settles it once that request is cancelled (for example, when its client
  // disconnects). It is only shared when the starting request's waitUntil()
  // keeps it running, which Workers allows for up to 30 seconds after the
  // request ends.
  private pendingIndex: Promise<StaticAssetCacheIndex | null> | undefined;

  constructor(readonly assets: AssetFetcher) {}

  private loadIndex(): Promise<StaticAssetCacheIndex | null> {
    if (this.index !== undefined) return Promise.resolve(this.index);
    if (this.pendingIndex) return this.pendingIndex;
    const ctx = getRequestExecutionContext();
    if (!ctx) return this.fetchIndex();
    const pending = this.fetchIndex().finally(() => {
      if (this.pendingIndex === pending) this.pendingIndex = undefined;
    });
    this.pendingIndex = pending;
    ctx.waitUntil(pending.catch(() => {}));
    return pending;
  }

  private async fetchIndex(): Promise<StaticAssetCacheIndex | null> {
    const response = await this.assets.fetch(
      `${assetReadOrigin()}${STATIC_ASSET_CACHE_PATH}/index.json`,
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      // The build writes no index when it packages no entries; any other
      // failure is retried by the next request.
      if (response.status === 404) this.index = null;
      return null;
    }
    const value: unknown = await response.json();
    return (this.index =
      value !== null && typeof value === "object" ? (value as StaticAssetCacheIndex) : null);
  }

  async get(key: string): Promise<CacheHandlerValue | null> {
    const id = await cacheAssetId(key);
    const metadata: unknown = (await this.loadIndex())?.[id];
    if (!isMetadata(metadata)) return null;

    const extension = metadata.kind;
    const origin = assetReadOrigin();
    const [bodyResponse, postponedResponse] = await Promise.all([
      this.assets.fetch(`${origin}${STATIC_ASSET_CACHE_PATH}/${id}.${extension}`),
      metadata.kind === "html" && metadata.postponed === true
        ? this.assets.fetch(`${origin}${STATIC_ASSET_CACHE_PATH}/${id}.postponed`)
        : undefined,
    ]);
    if (!bodyResponse.ok) {
      void postponedResponse?.body?.cancel().catch(() => {});
      return null;
    }

    let value:
      | CachedAppPageValue
      | CachedRouteValue
      | CachedPagesValue
      | CachedRedirectValue
      | null;
    if (metadata.kind === "not-found") {
      // The artifact only proves the snapshot exists; release its unread body.
      await bodyResponse.body?.cancel();
      value = null;
    } else if (metadata.kind === "redirect") {
      value = { kind: "REDIRECT", props: (await bodyResponse.json()) as object };
    } else if (metadata.kind === "pages") {
      const { html, pageData } = (await bodyResponse.json()) as Pick<
        CachedPagesValue,
        "html" | "pageData"
      >;
      value = {
        kind: "PAGES",
        html,
        pageData,
        headers: metadata.headers,
        status: metadata.status,
      };
    } else if (metadata.kind === "html") {
      value = {
        kind: "APP_PAGE",
        html: await bodyResponse.text(),
        rscData: undefined,
        headers: metadata.headers,
        // A fallback shell resumes from its resume data cache; without it the
        // shell falls through to a blocking render.
        postponed: await readPostponed(postponedResponse),
        prerendered: true,
        status: metadata.status,
      };
    } else if (metadata.kind === "rsc") {
      const unpacked = unpackSegments(await bodyResponse.arrayBuffer(), metadata.segments);
      if (!unpacked) return null;
      value = {
        kind: "APP_PAGE",
        html: "",
        rscData: unpacked.rscData,
        headers: metadata.headers,
        postponed: undefined,
        ...(unpacked.segmentData ? { segmentData: unpacked.segmentData } : {}),
        prerendered: true,
        status: metadata.status,
      };
    } else {
      value = {
        kind: "APP_ROUTE",
        body: await bodyResponse.arrayBuffer(),
        headers: metadata.headers ?? {},
        status: metadata.status ?? 200,
      };
    }

    return {
      lastModified: metadata.lastModified,
      ...(metadata.cacheControl ? { cacheControl: metadata.cacheControl } : {}),
      value,
    };
  }

  async set(
    _key: string,
    _data: IncrementalCacheValue | null,
    _ctx?: Record<string, unknown>,
  ): Promise<void> {}

  buildResponseHeaders(input: CdnCacheableHeaderInput): CdnResponseHeaders {
    return {
      "Cache-Control": input.pendingDynamicCheck ? "no-store, must-revalidate" : input.cacheControl,
    };
  }

  buildResponseIdentityHeaders(): CdnResponseHeaders {
    const buildId = process.env.__VINEXT_RSC_BUILD_IDENTITY || process.env.__VINEXT_BUILD_ID;
    return buildId ? { "X-Vinext-Build-Id": buildId } : {};
  }

  async revalidateTag(_tags: string | string[], _durations?: { expire?: number }): Promise<void> {}
}

export default function createStaticAssetsCacheAdapter({
  env,
  options,
}: {
  env?: Record<string, unknown>;
  options?: StaticAssetsAdapterOptions;
} = {}): CdnCacheAdapter {
  if (process.env.VINEXT_PRERENDER === "1") {
    return new DefaultCdnCacheAdapter(
      process.env.__VINEXT_RSC_BUILD_IDENTITY || process.env.__VINEXT_BUILD_ID,
    );
  }
  const binding = options?.binding ?? "ASSETS";
  const assets = env?.[binding];
  if (
    !assets ||
    typeof assets !== "object" ||
    !("fetch" in assets) ||
    typeof assets.fetch !== "function"
  ) {
    throw new Error(`[vinext] Static Assets binding \`${binding}\` is not configured.`);
  }
  return new StaticAssetsCacheAdapter(assets as AssetFetcher);
}
