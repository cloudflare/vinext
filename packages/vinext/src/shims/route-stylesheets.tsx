"use client";

import type { ReactNode } from "react";
import { preinit } from "react-dom";

/** The precedence @vitejs/plugin-rsc links server components' CSS with. */
const SERVER_STYLESHEET_PRECEDENCE = "vite-rsc/importer-resources";

/**
 * Renders its children. In the browser, first links the stylesheets of the
 * route segment it wraps (a layout, a template, a page or a slot's default),
 * as React renders that segment.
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
 * The segment is its child, so nothing in it renders before it: while its own
 * module loads, React can't render (or prerender) what it wraps. Each segment
 * has its own (see server/app-route-stylesheets.ts), so segments link their
 * stylesheets in the order the layouts above them render them (a slot before
 * `children`, or after), and a segment that doesn't render links none.
 *
 * It runs only when React renders the payload for a committing render. A
 * Flight hint would apply them as soon as any payload is decoded, a prefetch's
 * too, changing the current page's styles. The document the server rendered
 * already links them, so hydration finds them and adds nothing.
 */
export function RouteStylesheets({
  hrefs,
  crossOrigin,
  children,
}: {
  hrefs: readonly string[];
  /** next.config's crossOrigin, anonymous when unset: React keeps the first props it sees for a href. */
  crossOrigin: "anonymous" | "use-credentials";
  children?: ReactNode;
}) {
  if (typeof window !== "undefined") {
    for (const href of hrefs) {
      preinit(href, { as: "style", precedence: SERVER_STYLESHEET_PRECEDENCE, crossOrigin });
    }
  }
  return children;
}
