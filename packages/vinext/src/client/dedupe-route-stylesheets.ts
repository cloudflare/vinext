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
 * So once React links one of the route's stylesheets (with a precedence vinext
 * or plugin-rsc uses, for every media), this removes the plain copies of it a
 * loader appended, leaving React's link in the route's order. React
 * inserts its links only for a render it is committing, so a render it
 * discards changes nothing here. Both loaders skip a stylesheet already linked
 * under the same URL, but Vite's helper replaces a copy that failed to load
 * even then, so a copy appended after React's link goes the same way.
 */
export function installRouteStylesheetDedupe(): void {
  const head = typeof document === "undefined" ? null : document.head;
  if (!head || typeof MutationObserver === "undefined") return;

  new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof HTMLLinkElement)) continue;
        if (isRouteLink(node)) {
          for (const copy of head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
            if (isLoaderCopy(copy) && copy.href === node.href) removeOnceLinked(copy, node);
          }
          continue;
        }
        if (!isLoaderCopy(node)) continue;
        for (const linked of head.querySelectorAll<HTMLLinkElement>(
          'link[rel="stylesheet"][data-precedence]',
        )) {
          if (isRouteLink(linked) && linked.href === node.href) {
            removeOnceLinked(node, linked);
            break;
          }
        }
      }
    }
  }).observe(head, { childList: true });
}

/**
 * The precedences of the stylesheets vinext and @vitejs/plugin-rsc link: a
 * server component's CSS, a client reference's CSS, and a `next/dynamic`
 * component's CSS (shims/dynamic-preload-chunks.tsx).
 */
const ROUTE_PRECEDENCES = new Set([
  "vite-rsc/importer-resources",
  "vite-rsc/client-reference",
  "dynamic",
]);

/** A stylesheet link React hoisted for the route, for every media. */
function isRouteLink(link: HTMLLinkElement): boolean {
  return (
    link.rel === "stylesheet" &&
    ROUTE_PRECEDENCES.has(link.getAttribute("data-precedence") ?? "") &&
    !link.hasAttribute("media")
  );
}

/**
 * A stylesheet link a loader appended: no precedence, and none of the
 * attributes the loaders never set, so an app's own `<link>` with a media
 * query, a title or an integrity hash is left alone.
 */
function isLoaderCopy(link: HTMLLinkElement): boolean {
  return (
    link.rel === "stylesheet" &&
    !link.hasAttribute("data-precedence") &&
    !link.hasAttribute("media") &&
    !link.hasAttribute("title") &&
    !link.hasAttribute("integrity")
  );
}

/**
 * Removes a loader's copy once React's link for the same stylesheet has
 * loaded. The loader resolves once its copy loads or fails, so the copy stays
 * until then. If React's link fails, the copy stays: it may be the only one
 * that applies.
 */
function removeOnceLinked(copy: HTMLLinkElement, linked: HTMLLinkElement): void {
  whenSettled(copy, () => whenLoaded(linked, () => copy.remove()));
}

function whenSettled(link: HTMLLinkElement, callback: () => void): void {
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

function whenLoaded(link: HTMLLinkElement, callback: () => void): void {
  if (link.sheet) {
    callback();
    return;
  }
  const onLoad = () => {
    link.removeEventListener("load", onLoad);
    link.removeEventListener("error", onError);
    callback();
  };
  const onError = () => {
    link.removeEventListener("load", onLoad);
    link.removeEventListener("error", onError);
  };
  link.addEventListener("load", onLoad);
  link.addEventListener("error", onError);
}
