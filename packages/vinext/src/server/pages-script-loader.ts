/**
 * Renders the Pages Router `beforeInteractive` scripts a render collected
 * (vinext/shims/pages-script-loader) the way Next.js's `_document` does:
 *
 * - inline scripts as `<script data-nscript="beforeInteractive">` in `<head>`
 *   (`Head.getBeforeInteractiveInlineScripts`);
 * - `src` scripts as a `<link rel="preload" as="script">` in `<head>`
 *   (`Head.getPreloadMainLinks`) plus a `<script defer>` that runs before the
 *   framework scripts (`getPreNextScripts`). With
 *   `experimental.disableOptimizedLoading`, `<NextScript />` renders that
 *   script after `__NEXT_DATA__`, without `defer`.
 *
 * Inputs are concatenated into HTML: attribute names are gated and values and
 * inline bodies escaped here.
 */
import type { PagesBeforeInteractiveScript } from "vinext/shims/pages-script-loader";
import { escapeInlineContent } from "vinext/shims/head";
import { escapeHtmlAttr } from "./html.js";

// The attribute *name* can't be escaped, so only a conservative subset of the
// HTML attribute-name grammar passes (same gate as before-interactive-head.ts).
const VALID_ATTR_NAME = /^[a-zA-Z][\w.-]*$/;
// React never serializes string event props; raw HTML has to keep that
// boundary itself. HTML attribute names are case-insensitive.
const EVENT_HANDLER_ATTR_NAME = /^on/i;

type RenderOptions = {
  /** The request's CSP nonce, for scripts without their own. */
  scriptNonce?: string;
  /** `crossOrigin` from next.config, for scripts without their own. */
  crossOrigin?: string;
};

function renderAttribute(name: string, value: string): string {
  return value === "" ? ` ${name}` : ` ${name}="${escapeHtmlAttr(value)}"`;
}

function renderScriptTag(
  script: PagesBeforeInteractiveScript,
  defer: boolean,
  options: RenderOptions,
): string {
  let attrs = "";
  if (script.id) attrs += renderAttribute("id", script.id);
  if (script.src) attrs += renderAttribute("src", script.src);
  const nonce = script.nonce ?? options.scriptNonce;
  if (nonce) attrs += renderAttribute("nonce", nonce);
  let hasCrossOrigin = false;
  for (const [name, value] of Object.entries(script.attributes ?? {})) {
    if (!VALID_ATTR_NAME.test(name) || EVENT_HANDLER_ATTR_NAME.test(name)) continue;
    // `defer` and the marker are decided below.
    const lowerName = name.toLowerCase();
    if (lowerName === "defer" || lowerName === "data-nscript") continue;
    if (lowerName === "crossorigin") hasCrossOrigin = true;
    if (value === true) attrs += renderAttribute(name, "");
    else if (typeof value === "string") attrs += renderAttribute(name, value);
  }
  if (!hasCrossOrigin && options.crossOrigin) {
    attrs += renderAttribute("crossorigin", options.crossOrigin);
  }
  if (defer) attrs += " defer";
  attrs += ' data-nscript="beforeInteractive"';
  const body = script.content === undefined ? "" : escapeInlineContent(script.content, "script");
  return `<script${attrs}>${body}</script>`;
}

function renderPreloadLink(script: PagesBeforeInteractiveScript, options: RenderOptions): string {
  let attrs = renderAttribute("rel", "preload");
  attrs += renderAttribute("href", script.src ?? "");
  attrs += renderAttribute("as", "script");
  const nonce = script.nonce ?? options.scriptNonce;
  if (nonce) attrs += renderAttribute("nonce", nonce);
  const ownCrossOrigin = script.attributes?.crossorigin;
  const crossOrigin = typeof ownCrossOrigin === "string" ? ownCrossOrigin : options.crossOrigin;
  if (crossOrigin !== undefined) attrs += renderAttribute("crossorigin", crossOrigin);
  return `<link${attrs} />`;
}

/**
 * The scripts collected before the head was built. `head` goes into `<head>`
 * after the font tags and before the framework assets; `afterNextData` goes
 * right after the `__NEXT_DATA__` script.
 */
export function renderPagesBeforeInteractiveScripts(
  scripts: readonly PagesBeforeInteractiveScript[],
  options: RenderOptions & { disableOptimizedLoading: boolean },
): { head: string; afterNextData: string } {
  let inlineScripts = "";
  let preloadLinks = "";
  let srcScripts = "";
  for (const script of scripts) {
    if (!script.src) {
      inlineScripts += renderScriptTag(script, false, options);
      continue;
    }
    preloadLinks += renderPreloadLink(script, options);
    srcScripts += renderScriptTag(
      script,
      script.defer ?? !options.disableOptimizedLoading,
      options,
    );
  }
  return options.disableOptimizedLoading
    ? { head: inlineScripts + preloadLinks, afterNextData: srcScripts }
    : { head: inlineScripts + preloadLinks + srcScripts, afterNextData: "" };
}

/**
 * Scripts registered by Suspense content that rendered after the head was
 * sent. They go after the page root, still ahead of the hydration bootstrap:
 * without `defer` they run as the parser reaches them, before the deferred
 * framework scripts.
 */
export function renderLatePagesBeforeInteractiveScripts(
  scripts: readonly PagesBeforeInteractiveScript[],
  options: RenderOptions,
): string {
  let html = "";
  for (const script of scripts) html += renderScriptTag(script, script.defer === true, options);
  return html;
}
