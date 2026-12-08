import type {
  CdnAppPageDocument,
  CdnCacheAdapter,
  CdnCacheableHeaderInput,
  CdnResponseHeaders,
} from "vinext/shims/cdn-cache";

import createCloudflareCdnCacheAdapter from "./cdn-adapter.runtime.js";
import {
  captureResponseStoreAppPageDocument,
  captureResponseStoreFailedRender,
  captureResponseStoreRscData,
  captureResponseStoreStaticGeneration,
  deferResponseStoreAdmission,
  deferResponseStoreNotModified,
  purgeResponseStorePageResponses,
} from "./response-store-data.runtime.js";

/** Response Store owns page serving and SWR; vinext only emits admitted response policy. */
class ResponseStoreCdnCacheAdapter implements CdnCacheAdapter {
  readonly ownsBackgroundRevalidation = false;
  /** The gateway's page read hands a path's own shell to the render. */
  readonly pageReadsOwnShells = true;
  readonly requiresCompletedResponseAdmission = true;
  readonly responseStageCacheIdentity = "query-free";
  readonly responsePolicy: CdnCacheAdapter["responsePolicy"];

  constructor(private readonly headers: CdnCacheAdapter) {
    this.responsePolicy = headers.responsePolicy;
  }

  get(...args: Parameters<CdnCacheAdapter["get"]>) {
    return this.headers.get(...args);
  }
  set(...args: Parameters<CdnCacheAdapter["set"]>) {
    return this.headers.set(...args);
  }
  validateRequest(request: Request) {
    return this.headers.validateRequest?.(request) ?? null;
  }
  buildResponseIdentityHeaders(): CdnResponseHeaders {
    return this.headers.buildResponseIdentityHeaders?.() ?? {};
  }
  buildResponseHeaders(input: CdnCacheableHeaderInput): CdnResponseHeaders {
    return this.headers.buildResponseHeaders(input);
  }
  deferCompletedPageResponseAdmission(
    response: Response,
    complete: (response: Response) => Promise<Response>,
  ): Response | null {
    return deferResponseStoreAdmission(response, complete);
  }
  captureAppPageRscData(rscData: Promise<ArrayBuffer>): void {
    captureResponseStoreRscData(rscData);
  }
  captureAppPageDocument(): ((document: CdnAppPageDocument | null) => void) | undefined {
    return captureResponseStoreAppPageDocument();
  }
  deferNotModifiedResponse(): boolean {
    return deferResponseStoreNotModified();
  }
  captureFailedRender(): void {
    captureResponseStoreFailedRender();
  }
  captureStaticGeneration(isStatic: boolean): void {
    captureResponseStoreStaticGeneration(isStatic);
  }
  async revalidateTag(): Promise<void> {
    // The unified data adapter invalidates both response and data entries in
    // the same Response Store, so doing it again here would duplicate work.
  }
  async revalidateRegeneratedPage(tag: string): Promise<void> {
    // `res.revalidate()` invalidates nothing in the data adapter, so the
    // stored page responses would keep serving the page it replaced. Next.js
    // serves the regenerated page from then on
    // (server/api-utils/node/api-resolver.ts:247 revalidate(), v16.4.6).
    // When the gateway can key the render under the page's cookie-less GET,
    // it stores it there and drops the tag, so this runs only for the
    // revalidations it couldn't store.
    await purgeResponseStorePageResponses(tag);
  }
}

export default function createResponseStoreCdnCacheAdapter(
  context: Parameters<typeof createCloudflareCdnCacheAdapter>[0],
): CdnCacheAdapter {
  return new ResponseStoreCdnCacheAdapter(createCloudflareCdnCacheAdapter(context));
}
