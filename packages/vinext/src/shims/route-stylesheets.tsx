"use client";

import { preinit } from "react-dom";

/** The precedence @vitejs/plugin-rsc links server components' CSS with. */
const SERVER_STYLESHEET_PRECEDENCE = "vite-rsc/importer-resources";

/**
 * Renders nothing. In the browser, links the stylesheets of the route segments
 * a payload renders, in the route's order, as React renders the route, before
 * the segments below it.
 *
 * @vitejs/plugin-rsc links a server component's CSS with `<link
 * rel="stylesheet" precedence>` elements, which React inserts only as it
 * commits. A client render (the error shell's fallback, a client navigation)
 * can load a `next/dynamic` chunk before that: React.lazy calls its loader as
 * it renders, and Vite's preload helper then appends the chunk's stylesheets
 * at the end of `<head>`. A global stylesheet the route also links would then
 * land after the route's CSS modules and override them. Linking the route's
 * stylesheets first lets that helper find them in the document and skip them.
 *
 * It runs only when React renders the payload for a committing render. A
 * Flight hint would apply them as soon as any payload is decoded, a prefetch's
 * too, changing the current page's styles. The document the server rendered
 * already links them, so hydration finds them and adds nothing.
 */
export function RouteStylesheets({ hrefs }: { hrefs: readonly string[] }) {
  if (typeof window === "undefined") return null;
  for (const href of hrefs) {
    preinit(href, {
      as: "style",
      precedence: SERVER_STYLESHEET_PRECEDENCE,
      // As plugin-rsc's links: React keeps the first props it sees for a href.
      crossOrigin: "anonymous",
    });
  }
  return null;
}
