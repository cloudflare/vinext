import { getCdnCacheAdapter } from "vinext/shims/cdn-cache";
import type { AppPageStoreDecision } from "./app-page-cache-finalizer.js";
import { copyLinkHeaderProvenance } from "./app-response-header-provenance.js";
import { applyCdnResponseHeaders, NEVER_CACHE_CONTROL } from "./cache-control.js";
import { setCacheStateHeaders } from "./cache-headers.js";
import { NEXTJS_CACHE_HEADER, VINEXT_CACHE_HEADER } from "./headers.js";
import {
  generateETag,
  generatesETags,
  isPageNotModified,
  type PageConditionalRequest,
} from "./http-conditional.js";

export {
  readPageConditionalRequest as readAppPageConditionalRequest,
  type PageConditionalRequest as AppPageConditionalRequest,
} from "./http-conditional.js";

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
  request: PageConditionalRequest | undefined,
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
 * what it stored (server/response-cache/utils.ts), with the entry's policy. A
 * document is the stored string, with that string's ETag, so a MISS and the
 * HIT after it carry the same one. An RSC payload is a Buffer, sent without
 * one. A response that isn't stored is sent as it rendered, without an ETag.
 */
export async function sendStoredAppPageDocument(
  rendered: Response,
  stored: Promise<AppPageStoreDecision>,
  request: PageConditionalRequest | undefined,
  options: {
    isRscRequest?: boolean;
    /**
     * The document of a render that failed as it turned dynamic: the route's
     * error boundary for the error, or `null` without one to render.
     */
    renderTurnedDynamicDocument?: () => Promise<Response | null>;
  } = {},
): Promise<Response> {
  // The rendered body drains the render, which then ends its request context.
  const [renderedBody, decision] = await Promise.all([rendered.arrayBuffer(), stored]);
  if (decision === "render-error") {
    return failedPrerenderResponse(rendered, options.isRscRequest ? null : renderedBody);
  }
  if (decision === "turned-dynamic") {
    // Like a failed prerender, a 500 that's never stored. The page's own
    // render isn't sent: it's the dynamic output the static page can't have.
    // A Flight response is empty, so the router loads the document, which
    // shows the error boundary.
    const document = options.isRscRequest
      ? null
      : ((await options.renderTurnedDynamicDocument?.()) ?? null);
    return failedPrerenderResponse(
      document ?? rendered,
      document ? await document.arrayBuffer() : null,
    );
  }
  const headers = new Headers(rendered.headers);
  // The pending policy waits for the render to prove it was not dynamic
  // (shims/cdn-cache.ts); a stored render did.
  if (decision?.cacheControl) {
    applyCdnResponseHeaders(headers, { cacheControl: decision.cacheControl, tags: decision.tags });
    // A render that left its pending state out still sends the MISS it
    // stored, as Next.js sets `x-nextjs-cache: MISS` on a stored page's miss
    // (build/templates/app-page-runtime.ts:2039-2059).
    if (!headers.has(VINEXT_CACHE_HEADER)) setCacheStateHeaders(headers, "MISS");
  }
  const html = decision?.html;
  // The stored string can be shorter than the rendered one.
  if (html !== undefined) headers.delete("Content-Length");
  const response = new Response(html ?? renderedBody, {
    headers,
    status: rendered.status,
    statusText: rendered.statusText,
  });
  copyLinkHeaderProvenance(rendered.headers, response.headers);
  return html === undefined ? response : sendAppPageDocument(response, html, request);
}

/**
 * Answer a MISS whose render reported an error as Next.js answers a failed
 * prerender: a 500 with the error.tsx or global-error.tsx output the document
 * rendered, or an empty Flight response, which nothing stores, without a cache
 * state or an ETag. As in the on-demand revalidation that fails
 * (app-page-dispatch.ts).
 * Ported from Next.js 16.4.6: packages/next/src/build/templates/app-page-runtime.ts
 * (handleResponse's `'error' in cacheEntry` branch: status 500, x-nextjs-cache
 * removed, the never-cache Cache-Control, `generateEtags: false`)
 */
export function failedPrerenderResponse(
  rendered: Response,
  body: ArrayBuffer | ReadableStream<Uint8Array> | string | null,
): Response {
  const headers = new Headers(rendered.headers);
  headers.delete(VINEXT_CACHE_HEADER);
  headers.delete(NEXTJS_CACHE_HEADER);
  headers.delete("Content-Length");
  headers.delete("ETag");
  headers.set("Cache-Control", NEVER_CACHE_CONTROL);
  applyCdnResponseHeaders(headers, { cacheControl: NEVER_CACHE_CONTROL });
  // A Flight response is empty, so the router loads the document instead.
  const failed = new Response(body, { headers, status: 500 });
  copyLinkHeaderProvenance(rendered.headers, failed.headers);
  return failed;
}
