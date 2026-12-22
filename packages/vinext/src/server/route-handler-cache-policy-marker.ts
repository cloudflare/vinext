import { copyLinkHeaderProvenance } from "./app-response-header-provenance.js";
import { preserveFullyBufferedBodyMetadata } from "./fully-buffered-response.js";
import { VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER } from "./headers.js";
import { isWebSocketUpgradeResponse } from "./websocket-upgrade-response.js";

function withRouteHandlerMarker(response: Response, name: string, value: string | null) {
  try {
    if (value === null) response.headers.delete(name);
    else response.headers.set(name, value);
    return response;
  } catch {
    // Fetch/service-binding responses may have immutable headers.
  }
  // Workerd copies cf, webSocket and encodeBody from a Response init.
  const rebuilt = preserveFullyBufferedBodyMetadata(
    response,
    new Response(response.body, response as ResponseInit),
  );
  copyLinkHeaderProvenance(response.headers, rebuilt.headers);
  if (value === null) rebuilt.headers.delete(name);
  else rebuilt.headers.set(name, value);
  return rebuilt;
}

/** Mark a bypassed Route Handler response that keeps its handler's own Cache-Control. */
export function markAppRouteHandlerOwnCachePolicy(response: Response): Response {
  if (isWebSocketUpgradeResponse(response)) return response;
  return withRouteHandlerMarker(response, VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER, "1");
}

/** Read and drop the own-policy marker of a Route Handler response. */
export function takeAppRouteHandlerOwnCachePolicyMarker(response: Response): {
  keptOwnCachePolicy: boolean;
  response: Response;
} {
  if (!response.headers.has(VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER)) {
    return { keptOwnCachePolicy: false, response };
  }
  return {
    keptOwnCachePolicy: true,
    response: withRouteHandlerMarker(response, VINEXT_ROUTE_HANDLER_CACHE_POLICY_HEADER, null),
  };
}
