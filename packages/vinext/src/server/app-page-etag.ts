import { getCdnCacheAdapter } from "vinext/shims/cdn-cache";
import type { AppPageStoredDocument } from "./app-page-cache-finalizer.js";
import { copyLinkHeaderProvenance } from "./app-response-header-provenance.js";
import { applyCdnResponseHeaders } from "./cache-control.js";
import { generateETag, generatesETags, isPageNotModified } from "./http-conditional.js";

/** The request headers Next.js's `fresh` reads to answer a page with a 304. */
export type AppPageConditionalRequest = {
  cacheControl?: string;
  ifModifiedSince?: string;
  ifNoneMatch?: string;
};

export function readAppPageConditionalRequest(request: Request): AppPageConditionalRequest {
  return {
    cacheControl: request.headers.get("Cache-Control") ?? undefined,
    ifModifiedSince: request.headers.get("If-Modified-Since") ?? undefined,
    ifNoneMatch: request.headers.get("If-None-Match") ?? undefined,
  };
}

/**
 * Send an App page document as Next.js sends a static one. `sendRenderResult`
 * (server/send-payload.ts) gives a page whose RenderResult is a string an ETag
 * of that string, and answers a request it matches with a 304. App Router
 * builds that string for every page with an ISR cache key
 * (build/templates/app-page-runtime.ts): a prerendered or stored page, and a
 * MISS, which the response cache buffers before it sends it
 * (server/response-cache/utils.ts). A dynamic render, a resumed shell and an
 * RSC payload are streams or Buffers, sent without one.
 *
 * With `generateEtags: false`, Next.js gives the page no ETag.
 */
export function sendAppPageDocument(
  response: Response,
  html: string,
  request: AppPageConditionalRequest | undefined,
): Response {
  if (!generatesETags()) return response;
  const etag = generateETag(html);
  // Next.js's `sendEtagResponse` sets the ETag over one the page set.
  response.headers.set("ETag", etag);
  if (
    !request ||
    !isPageNotModified(request, etag) ||
    // An adapter that stores the completed response sends the 304 itself, so
    // it stores the page rather than the 304.
    getCdnCacheAdapter().deferNotModifiedResponse?.() === true
  ) {
    return response;
  }
  void response.body?.cancel().catch(() => {});
  // Next.js sends the 304 before it sets the payload's headers, so it carries
  // no representation or body framing headers.
  const headers = new Headers(response.headers);
  for (const name of ["Content-Encoding", "Content-Length", "Content-Type", "Transfer-Encoding"]) {
    headers.delete(name);
  }
  const notModified = new Response(null, { headers, status: 304 });
  copyLinkHeaderProvenance(response.headers, notModified.headers);
  return notModified;
}

/**
 * Send a MISS once its store decision is made, as Next.js's response cache
 * stores a page before it sends it (server/response-cache/index.ts) and sends
 * the string it stored (server/response-cache/utils.ts), with the entry's
 * policy and that string's ETag. So a MISS and the HIT after it carry the same
 * ETag. A document that isn't stored is sent as it rendered, without one.
 */
export async function sendStoredAppPageDocument(
  rendered: Response,
  stored: Promise<AppPageStoredDocument | null>,
  request: AppPageConditionalRequest | undefined,
): Promise<Response> {
  // The rendered body drains the render, which then ends its request context.
  const [renderedHtml, document] = await Promise.all([rendered.text(), stored]);
  const headers = new Headers(rendered.headers);
  // The pending policy waits for the render to prove it was not dynamic
  // (shims/cdn-cache.ts); a stored render did.
  if (document?.cacheControl) {
    applyCdnResponseHeaders(headers, { cacheControl: document.cacheControl, tags: document.tags });
  }
  // The stored string can be shorter than the rendered one.
  if (document) headers.delete("Content-Length");
  const html = document ? document.html : renderedHtml;
  const response = new Response(html, {
    headers,
    status: rendered.status,
    statusText: rendered.statusText,
  });
  copyLinkHeaderProvenance(rendered.headers, response.headers);
  return document ? sendAppPageDocument(response, html, request) : response;
}
