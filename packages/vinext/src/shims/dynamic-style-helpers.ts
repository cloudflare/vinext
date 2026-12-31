/**
 * Shared stylesheet helpers for `next/dynamic` and `DynamicPreloadChunks`.
 *
 * Intentionally NOT marked `"use client"` so `dynamic.ts` can call
 * `resolveDynamicStyleHrefs` directly from Server Components (RSC), SSR, and
 * Client Components without crossing a client-reference boundary.
 */
import { getPagesClientAssets } from "vinext/server/pages-client-assets";
import { appendAssetDeploymentIdQuery } from "../utils/deployment-id.js";

const NEXT_STATIC_PREFIX = "/_next/static/";

export function dynamicPreloadHref(file: string): string {
  if (
    file.startsWith("/") ||
    file.startsWith("http://") ||
    file.startsWith("https://") ||
    file.startsWith("//")
  ) {
    return file;
  }
  return `/${file}`;
}

export function resolveDynamicPreloadFiles(moduleIds: readonly string[] | undefined): string[] {
  if (!moduleIds || moduleIds.length === 0) return [];

  const preloadMap = getPagesClientAssets().dynamicPreloads;
  if (!preloadMap) return [];

  // NB: a missing key is NOT necessarily an error — a Server Component that
  // dynamically imports another Server Component has no client chunk and so is
  // legitimately absent from the map. We therefore can't reliably warn on a miss
  // at runtime without false positives; key-space integrity is instead guarded
  // by the realpath-normalising module-ID resolver (dynamic-preload-metadata.ts)
  // and the production round-trip tests.
  const files: string[] = [];
  const seen = new Set<string>();
  for (const moduleId of moduleIds) {
    for (const file of preloadMap[moduleId] ?? []) {
      if (seen.has(file)) continue;
      seen.add(file);
      files.push(file);
    }
  }

  return files;
}

export function formatVersionedStylesheetHref(file: string): string {
  const assetHref = dynamicPreloadHref(file);
  // Before Vite 8.3.2 every stylesheet href stays unversioned (see
  // renderVinextBuiltUrl), so this one matches the page's links.
  return process.env.__VINEXT_UNVERSIONED_STYLESHEETS === "1"
    ? assetHref
    : appendAssetDeploymentIdQuery(assetHref);
}

/**
 * Resolve the stylesheet hrefs for a `next/dynamic()` boundary across all
 * modes (dev via `virtual:vinext-dynamic-css`, production client via build-time
 * `loadableGenerated.css` or RSC-serialized `css` prop, production server via
 * `getPagesClientAssets()`).
 */
export function resolveDynamicStyleHrefs(
  moduleIds: readonly string[] | undefined,
  css?: readonly string[],
): string[] {
  const hrefs: string[] = [];
  const seen = new Set<string>();

  if (Array.isArray(css) && css.length > 0) {
    for (const file of css) {
      if (!file) continue;
      const href = formatVersionedStylesheetHref(file);
      if (seen.has(href)) continue;
      seen.add(href);
      hrefs.push(href);
    }
    return hrefs;
  }

  if (typeof window !== "undefined") {
    return hrefs;
  }

  for (const file of resolveDynamicPreloadFiles(moduleIds)) {
    const assetHref = dynamicPreloadHref(file);
    if (!assetHref.endsWith(".css")) continue;
    const href = formatVersionedStylesheetHref(file);
    if (seen.has(href)) continue;
    seen.add(href);
    hrefs.push(href);
  }

  return hrefs;
}

export function getCrossEnvCssAssets(): readonly string[] | undefined {
  return getPagesClientAssets().crossEnvCssAssets;
}

/**
 * Resolve the subset of `styleHrefs` that are shared with RSC (and therefore
 * belong in `vite-rsc/importer-resources` rather than `dynamic`). Uses
 * `sharedCss` when provided (dev or client build metadata), falling back to
 * `getPagesClientAssets().crossEnvCssAssets` on production servers so Server
 * Components calling `next/dynamic()` serialize `sharedCss` across the RSC
 * boundary.
 */
export function resolveDynamicSharedStyleHrefs(
  styleHrefs: readonly string[] | undefined,
  sharedCss?: readonly string[],
): string[] | undefined {
  if (Array.isArray(sharedCss) && sharedCss.length > 0) {
    const result: string[] = [];
    const seen = new Set<string>();
    for (const file of sharedCss) {
      if (!file) continue;
      const href = formatVersionedStylesheetHref(file);
      if (seen.has(href)) continue;
      seen.add(href);
      result.push(href);
    }
    return result.length > 0 ? result : undefined;
  }

  if (!styleHrefs || styleHrefs.length === 0) return undefined;
  const crossEnvCssAssets = getCrossEnvCssAssets();
  if (!crossEnvCssAssets || crossEnvCssAssets.length === 0) return undefined;

  const crossEnvSet = new Set<string>();
  for (const file of crossEnvCssAssets) {
    if (!file) continue;
    crossEnvSet.add(formatVersionedStylesheetHref(file));
  }

  const matched: string[] = [];
  const seen = new Set<string>();
  for (const file of styleHrefs) {
    if (!file) continue;
    const href = formatVersionedStylesheetHref(file);
    if (!crossEnvSet.has(href) || seen.has(href)) continue;
    seen.add(href);
    matched.push(href);
  }
  return matched.length > 0 ? matched : undefined;
}

function resolveAbsoluteUrl(href: string): string | null {
  try {
    return new URL(href, document.baseURI).href;
  } catch {
    return null;
  }
}

function extractNextStaticPath(href: string): string | null {
  try {
    const pathname = new URL(href, document.baseURI).pathname;
    const idx = pathname.indexOf(NEXT_STATIC_PREFIX);
    return idx >= 0 ? pathname.slice(idx) : null;
  } catch {
    return null;
  }
}

export function getInlineStyleCoveredUrls(): Set<string> | null {
  if (typeof document === "undefined") return null;
  const styles = document.head.querySelectorAll<HTMLStyleElement>("style[data-href]");
  if (styles.length === 0) return null;

  const covered = new Set<string>();
  for (const style of styles) {
    const dataHref = style.getAttribute("data-href");
    if (!dataHref) continue;
    for (const token of dataHref.split(/\s+/)) {
      if (!token) continue;
      covered.add(token);
      const abs = resolveAbsoluteUrl(token);
      if (abs) covered.add(abs);
      const staticPath = extractNextStaticPath(token);
      if (staticPath) covered.add(staticPath);
    }
  }
  return covered;
}

export function isCoveredByInlineStyle(href: string, covered: Set<string> | null): boolean {
  if (!covered) return false;
  if (covered.has(href)) return true;
  const abs = resolveAbsoluteUrl(href);
  if (abs !== null && covered.has(abs)) return true;
  const staticPath = extractNextStaticPath(href);
  return staticPath !== null && covered.has(staticPath);
}

/**
 * Remove duplicate un-precedenced `<link rel="stylesheet">` tags appended by
 * Vite's preload helper when a stylesheet in `hrefs` is already covered by an
 * inlined `<style data-href>` (under `experimental.inlineCss`) or by a
 * React-managed `<link rel="stylesheet" data-precedence>`.
 */
export function cleanupInlineCssDuplicateLinks(hrefs: readonly string[]): void {
  if (typeof document === "undefined" || hrefs.length === 0) return;
  const inlineCovered = getInlineStyleCoveredUrls();
  const precedenceCovered = new Set<string>();
  for (const link of document.head.querySelectorAll<HTMLLinkElement>(
    'link[rel="stylesheet"][data-precedence]',
  )) {
    const raw = link.getAttribute("href");
    if (raw) {
      precedenceCovered.add(raw);
      const staticPath = extractNextStaticPath(raw);
      if (staticPath) precedenceCovered.add(staticPath);
    }
    if (link.href) {
      precedenceCovered.add(link.href);
      const staticPath = extractNextStaticPath(link.href);
      if (staticPath) precedenceCovered.add(staticPath);
    }
  }
  if (!inlineCovered && precedenceCovered.size === 0) return;

  const targetUrls = new Set<string>();
  for (const href of hrefs) {
    const abs = resolveAbsoluteUrl(href);
    const staticPath = extractNextStaticPath(href);
    const isCovered =
      isCoveredByInlineStyle(href, inlineCovered) ||
      precedenceCovered.has(href) ||
      (abs !== null && precedenceCovered.has(abs)) ||
      (staticPath !== null && precedenceCovered.has(staticPath));
    if (!isCovered) continue;
    targetUrls.add(href);
    if (abs) targetUrls.add(abs);
    if (staticPath) targetUrls.add(staticPath);
  }
  if (targetUrls.size === 0) return;

  for (const link of document.head.querySelectorAll<HTMLLinkElement>(
    'link[rel="stylesheet"]:not([data-precedence])',
  )) {
    const raw = link.getAttribute("href");
    const staticPath = raw
      ? extractNextStaticPath(raw)
      : link.href
        ? extractNextStaticPath(link.href)
        : null;
    if (
      (raw && targetUrls.has(raw)) ||
      (link.href && targetUrls.has(link.href)) ||
      (staticPath && targetUrls.has(staticPath))
    ) {
      link.remove();
    }
  }
}

const IMPORTER_RESOURCES_PRECEDENCE = "vite-rsc/importer-resources";

/**
 * Reconcile `<link rel="stylesheet">` elements for `entries` right after React
 * commits (`useLayoutEffect`):
 * 1. Remove any un-precedenced duplicate appended by Vite's `__vitePreload`
 *    when the href is already covered by an inline `<style>` or a
 *    `[data-precedence]` `<link>`.
 * 2. When React's `acquireResource()` adopted Vite's un-precedenced `<link>` in
 *    place at the end of `<head>` (which happens under absolute `assetPrefix`
 *    when `<Resources />` and `__vitePreload` emit the exact same absolute
 *    `href` string), tag that adopted `<link>` with its React `data-precedence`
 *    and move it into its precedence slot before browser paint.
 */
export function reconcileDynamicStylesheetLinks(
  entries: ReadonlyArray<{ href: string; precedence: string }>,
): void {
  if (typeof document === "undefined" || entries.length === 0) return;
  cleanupInlineCssDuplicateLinks(entries.map((entry) => entry.href));

  const inlineCovered = getInlineStyleCoveredUrls();
  for (const { href, precedence } of entries) {
    if (isCoveredByInlineStyle(href, inlineCovered)) continue;
    const absHref = resolveAbsoluteUrl(href);
    const staticPath = extractNextStaticPath(href);

    let hasPrecedenceLink = false;
    for (const link of document.head.querySelectorAll<HTMLLinkElement>(
      'link[rel="stylesheet"][data-precedence]',
    )) {
      const raw = link.getAttribute("href");
      const linkStatic = raw
        ? extractNextStaticPath(raw)
        : link.href
          ? extractNextStaticPath(link.href)
          : null;
      if (
        raw === href ||
        (absHref !== null && link.href === absHref) ||
        (staticPath !== null && linkStatic === staticPath)
      ) {
        hasPrecedenceLink = true;
        break;
      }
    }
    if (hasPrecedenceLink) continue;

    let adoptedLink: HTMLLinkElement | null = null;
    for (const link of document.head.querySelectorAll<HTMLLinkElement>(
      'link[rel="stylesheet"]:not([data-precedence])',
    )) {
      const raw = link.getAttribute("href");
      const linkStatic = raw
        ? extractNextStaticPath(raw)
        : link.href
          ? extractNextStaticPath(link.href)
          : null;
      if (
        raw === href ||
        (absHref !== null && link.href === absHref) ||
        (staticPath !== null && linkStatic === staticPath)
      ) {
        adoptedLink = link;
        break;
      }
    }
    if (!adoptedLink) continue;

    adoptedLink.setAttribute("data-precedence", precedence);
    const nodes = Array.from(
      document.head.querySelectorAll<HTMLElement>(
        'link[rel="stylesheet"][data-precedence],style[data-precedence]',
      ),
    ).filter((node) => node !== adoptedLink);

    let firstMatchingLink: HTMLElement | null = null;
    let lastMatching: HTMLElement | null = null;
    for (const node of nodes) {
      if (node.dataset.precedence === precedence) {
        if (!firstMatchingLink && node.tagName === "LINK") firstMatchingLink = node;
        lastMatching = node;
      }
    }
    if (precedence === IMPORTER_RESOURCES_PRECEDENCE && firstMatchingLink) {
      firstMatchingLink.before(adoptedLink);
    } else if (lastMatching) {
      lastMatching.after(adoptedLink);
    } else if (precedence === IMPORTER_RESOURCES_PRECEDENCE) {
      const firstPrecedence = nodes[0] ?? null;
      if (firstPrecedence) firstPrecedence.before(adoptedLink);
    } else if (nodes.length > 0) {
      nodes[nodes.length - 1]!.after(adoptedLink);
    }
  }
}
