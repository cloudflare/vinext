/**
 * Renders the Pages Router `beforeInteractive` scripts a render collected
 * (vinext/shims/pages-script-loader) the way Next.js's `_document` does:
 *
 * - inline scripts as `<script data-nscript="beforeInteractive">` in `<head>`
 *   (`Head.getBeforeInteractiveInlineScripts`);
 * - `src` scripts as a `<script defer>` that runs before the framework
 *   scripts (`getPreNextScripts`). With `experimental.disableOptimizedLoading`,
 *   `<NextScript />` renders that script after `__NEXT_DATA__`, without
 *   `defer`, and `<Head>` preloads it with a `<link rel="preload"
 *   as="script">` (`Head.getPreloadMainLinks`, which Next.js renders only
 *   then: `disableJsPreload` is `!disableOptimizedLoading`).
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
  /** The Document's CSP nonce. */
  scriptNonce?: string;
  /** The Document's `crossOrigin`, from next.config. */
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
  // Next.js's Document sets `nonce` and `crossOrigin` after the script's own
  // props, so they win: an inline script takes the Document's nonce only
  // (`getBeforeInteractiveInlineScripts`), a `src` script keeps its own nonce
  // first (`getPreNextScripts`), and both take the Document's crossOrigin,
  // dropping the script's own (pages/_document.tsx).
  const nonce = script.src ? script.nonce || options.scriptNonce : options.scriptNonce;
  if (nonce) attrs += renderAttribute("nonce", nonce);
  for (const [name, value] of Object.entries(script.attributes ?? {})) {
    if (!VALID_ATTR_NAME.test(name) || EVENT_HANDLER_ATTR_NAME.test(name)) continue;
    // `defer`, `crossorigin` and the marker are decided here.
    const lowerName = name.toLowerCase();
    if (lowerName === "defer" || lowerName === "data-nscript" || lowerName === "crossorigin") {
      continue;
    }
    if (value === true) attrs += renderAttribute(name, "");
    else if (typeof value === "string") attrs += renderAttribute(name, value);
  }
  if (options.crossOrigin) attrs += renderAttribute("crossorigin", options.crossOrigin);
  if (defer) attrs += " defer";
  attrs += ' data-nscript="beforeInteractive"';
  const body = script.content === undefined ? "" : escapeInlineContent(script.content, "script");
  return `<script${attrs}>${body}</script>`;
}

function renderPreloadLink(script: PagesBeforeInteractiveScript, options: RenderOptions): string {
  let attrs = renderAttribute("rel", "preload");
  attrs += renderAttribute("href", script.src ?? "");
  attrs += renderAttribute("as", "script");
  // Next.js preloads with the Document's nonce and crossOrigin only, not the
  // script's own (`getPreloadMainLinks` in pages/_document.tsx).
  if (options.scriptNonce) attrs += renderAttribute("nonce", options.scriptNonce);
  if (options.crossOrigin) attrs += renderAttribute("crossorigin", options.crossOrigin);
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
    // Next.js's Head preloads them only with disableOptimizedLoading
    // (pages/_document.tsx, `disableJsPreload`, v16.4.6): the deferred
    // script in the head needs none.
    if (options.disableOptimizedLoading) preloadLinks += renderPreloadLink(script, options);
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
