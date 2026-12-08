"use client";

import { useLayoutEffect } from "react";
import { preload } from "react-dom";
import { INLINE_FONT_HREFS_ATTRIBUTE } from "../client/browser-globals.js";
import { useScriptNonce } from "./script-nonce-context.js";

/**
 * The `next/font` CSS and preloads of an App Router route's server
 * components, which never run in the browser. A call whose CSS is a CSS module
 * (see `plugins/font-css.ts`) comes as the href of its stylesheet, linked like
 * the route's other CSS, as Next.js links font CSS. Other rules (a call the
 * build could not read statically) come as text, which the document carries
 * in its `<style data-vinext-fonts>` block and a client navigation adds when
 * the document lacks it.
 */
export type AppRouteFonts = {
  styles: readonly string[];
  preloads: readonly { href: string; type: string }[];
  links: readonly string[];
  stylesheets?: readonly string[];
  /** next.config's `crossOrigin` for the stylesheets; unset links them anonymously. */
  crossOrigin?: "anonymous" | "use-credentials";
};

/**
 * The precedence of the font stylesheets. React orders a precedence group by
 * where it first meets it, so a document that renders fonts puts them ahead
 * of the route's other CSS, while a navigation that first brings them appends
 * them after the CSS the document has, as Next.js appends a navigation's new
 * sheets to its single `next` precedence.
 */
const FONT_STYLESHEET_PRECEDENCE = "vinext/fonts";

function documentHasStyle(css: string): boolean {
  for (const style of document.querySelectorAll("style")) {
    if (style.textContent?.includes(css)) return true;
  }
  return false;
}

function documentHasStylesheet(href: string): boolean {
  for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    if (link.getAttribute("href") === href) return true;
  }
  // With experimental.inlineCss the document holds the stylesheet's CSS in an
  // inline style, which names it, instead of linking it.
  for (const style of document.querySelectorAll(`style[${INLINE_FONT_HREFS_ATTRIBUTE}]`)) {
    if (style.getAttribute(INLINE_FONT_HREFS_ATTRIBUTE)?.split(" ").includes(href)) return true;
  }
  return false;
}

/**
 * The nonce the document's own font or inline styles carry, for a CSP; else
 * its scripts' one, as a document without fonts may have no style to copy.
 */
function documentStyleNonce(): string {
  for (const selector of ["style[data-vinext-fonts]", "style[nonce]", "script[nonce]"]) {
    const nonce = document.querySelector<HTMLElement>(selector)?.nonce;
    if (nonce) return nonce;
  }
  return "";
}

/** Add the route's font rules, stylesheets and preloads the document lacks. */
export function insertRouteFonts(fonts: AppRouteFonts): void {
  const nonce = documentStyleNonce();
  for (const href of fonts.links) {
    if (documentHasStylesheet(href)) continue;
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = href;
    if (nonce) link.nonce = nonce;
    document.head.appendChild(link);
  }
  for (const { href, type } of fonts.preloads) {
    preload(href, { as: "font", type, crossOrigin: "" });
  }
  const missing = fonts.styles.filter((css) => !documentHasStyle(css));
  if (missing.length === 0) return;
  const style = document.createElement("style");
  style.setAttribute("data-vinext-fonts", "");
  if (nonce) style.nonce = nonce;
  style.textContent = missing.join("\n");
  document.head.appendChild(style);
}

/**
 * Links the route's font stylesheets, which React hoists into the head and
 * loads before it shows a client navigation's route, with the nonce of the
 * request on the server and the document's one in the browser, so a CSP that
 * names the nonce in `style-src` admits them. On the client it also adds the
 * route's other font rules the document lacks, after a client navigation to
 * the route. The document that the server rendered for the route already has
 * them, so hydration adds nothing.
 */
export function RouteFontsInsertion(fonts: AppRouteFonts) {
  // A payload re-renders the route with equal fonts in a new object.
  const key = JSON.stringify(fonts);
  useLayoutEffect(() => insertRouteFonts(JSON.parse(key) as AppRouteFonts), [key]);
  const requestNonce = useScriptNonce();
  const stylesheets = fonts.stylesheets ?? [];
  if (stylesheets.length === 0) return null;
  // As @vitejs/plugin-rsc links server CSS, which can name the same file,
  // unless next.config asks for credentials, as Next.js links stylesheets.
  const crossOrigin = fonts.crossOrigin === "use-credentials" ? "use-credentials" : "anonymous";
  const nonce =
    (requestNonce ?? (typeof document === "undefined" ? undefined : documentStyleNonce())) ||
    undefined;
  if (typeof document !== "undefined") {
    // React preloads a stylesheet it inserts without the stylesheet's nonce,
    // which a `style-src 'nonce-…'` policy blocks. It takes this preload,
    // which has the nonce, instead.
    for (const href of stylesheets) {
      preload(href, { as: "style", crossOrigin, nonce });
    }
  }
  return stylesheets.map((href) => (
    <link
      key={href}
      rel="stylesheet"
      href={href}
      precedence={FONT_STYLESHEET_PRECEDENCE}
      crossOrigin={crossOrigin}
      nonce={nonce}
    />
  ));
}
