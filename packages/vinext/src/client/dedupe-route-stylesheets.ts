/**
 * Keeps a stylesheet that a route links and a dynamic import also loads in the
 * route's place in the cascade (production builds only).
 *
 * @vitejs/plugin-rsc links a server component's CSS with `<link
 * rel="stylesheet" precedence>` elements, which React inserts in their
 * precedence group as it commits a render. A client render (a client
 * navigation, the error shell's fallback) can load a `next/dynamic` chunk
 * before that: React.lazy calls its loader as it renders, and Vite's preload
 * helper (or vinext's client reference loader) then appends the chunk's
 * stylesheets at the end of `<head>`, with an absolute `href` React doesn't
 * match against its own links. A global stylesheet the route also links would
 * then stay after the route's CSS modules and override them.
 *
 * So once React links a stylesheet with a precedence, this removes the copies
 * of it a loader appended, leaving React's link in the route's order. React
 * inserts its links only for a render it is committing, so a render it
 * discards changes nothing here. Both loaders skip a stylesheet already linked
 * under the same URL, so a copy appended after React's link never exists.
 */
export function installRouteStylesheetDedupe(): void {
  const head = typeof document === "undefined" ? null : document.head;
  if (!head || typeof MutationObserver === "undefined") return;

  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!isStylesheetLink(node) || !node.hasAttribute("data-precedence")) continue;
        for (const copy of head.querySelectorAll<HTMLLinkElement>(
          'link[rel="stylesheet"]:not([data-precedence])',
        )) {
          if (copy.href !== node.href) continue;
          // The loader that appended the copy resolves once it loads, so it
          // stays until then; React's link applies the same rules once loaded.
          whenLoaded(copy, () => whenLoaded(node, () => copy.remove()));
        }
      }
    }
  }).observe(head, { childList: true });
}

function isStylesheetLink(node: Node): node is HTMLLinkElement {
  return node instanceof HTMLLinkElement && node.rel === "stylesheet";
}

function whenLoaded(link: HTMLLinkElement, callback: () => void): void {
  if (link.sheet) {
    callback();
    return;
  }
  const onSettled = () => {
    link.removeEventListener("load", onSettled);
    link.removeEventListener("error", onSettled);
    callback();
  };
  link.addEventListener("load", onSettled);
  link.addEventListener("error", onSettled);
}
