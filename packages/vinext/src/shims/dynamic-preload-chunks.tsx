"use client";

/**
 * Preload links for rendered next/dynamic() boundaries.
 *
 * This MUST be a "use client" component. next/dynamic() can be called from
 * either a Server Component or a Client Component. If this rendered in the
 * environment of the call site, a Server-Component call site would render it in
 * the RSC environment, where the script-nonce React context is unavailable
 * (createContext is not callable in react-server), so emitted preload links
 * would drop the request CSP nonce — a CSP violation under
 * `script-src 'nonce-…' 'strict-dynamic'`.
 *
 * Marking it "use client" forces it into the SSR pass (where vinext installs
 * the ScriptNonceProvider via withScriptNonce()), so the nonce is available
 * regardless of whether the dynamic() call site is a Server or Client
 * Component. This mirrors Next.js's <PreloadChunks> ('use client') and vinext's
 * own next/script shim.
 *
 * Stylesheets are rendered with React `precedence="dynamic"` on BOTH server
 * and client (matching Next.js canary `render-css-resource.tsx`), and as
 * `<style precedence="dynamic" href>` on the server when `experimental.inlineCss`
 * has inlined CSS for the href without a CSP nonce. Rendering them on the
 * client lets React own ordering and deduplication on CSR error shells and
 * client-side navigations as well as hard SSR loads.
 *
 * Deliberate divergence from Next.js: for CSS we render
 * `<link rel="stylesheet">` WITHOUT `as="style"`. Next.js emits `as="style"`,
 * but per the HTML spec `as` is only meaningful on `rel="preload"`/`modulepreload`
 * — on `rel="stylesheet"` it is ignored by browsers and is semantically wrong.
 * React keys stylesheet resources on href + precedence, not `as`, so omitting it
 * is safe. This is an intentional, documented difference, not a parity bug.
 */
import React from "react";
import { preinit } from "react-dom";
import { getPagesClientAssets, type AssetCrossOrigin } from "vinext/server/pages-client-assets";
import { useIsAppRouterTree } from "./app-router-tree-context.js";
import { useInitialStylesheetHrefs, useScriptNonce } from "./script-nonce-context.js";
import {
  dynamicPreloadHref,
  formatVersionedStylesheetHref,
  getCrossEnvCssAssets,
  getInlineStyleCoveredUrls,
  isCoveredByInlineStyle,
  reconcileDynamicStylesheetLinks,
  resolveDynamicPreloadFiles,
  resolveDynamicStyleHrefs,
} from "./dynamic-style-helpers.js";

const NEXT_STATIC_PREFIX = "/_next/static/";
const IMPORTER_RESOURCES_PRECEDENCE = "vite-rsc/importer-resources";
const CLIENT_NONCE_SELECTORS = [
  "meta[property=csp-nonce]",
  "style[data-vinext-fonts]",
  "style[nonce]",
  "script[nonce]",
] as const;

function lookupInlineCss(manifest: Readonly<Record<string, string>>, href: string): string | null {
  if (Object.prototype.hasOwnProperty.call(manifest, href)) {
    return manifest[href] ?? "";
  }
  try {
    const pathname = new URL(href, "http://vinext.local").pathname;
    if (Object.prototype.hasOwnProperty.call(manifest, pathname)) {
      return manifest[pathname] ?? "";
    }
    const nextStaticIndex = pathname.indexOf(NEXT_STATIC_PREFIX);
    if (nextStaticIndex > 0) {
      const stripped = pathname.slice(nextStaticIndex);
      if (Object.prototype.hasOwnProperty.call(manifest, stripped)) {
        return manifest[stripped] ?? "";
      }
    }
  } catch {
    // Non-URL hrefs cannot match a pathname entry.
  }
  return null;
}

function getClientCrossOrigin(): AssetCrossOrigin {
  if (typeof window !== "undefined") {
    const attr =
      typeof document !== "undefined"
        ? document.getElementById("_R_")?.getAttribute("crossorigin")
        : null;
    if (attr === "use-credentials" || attr === "anonymous") return attr;
    return "";
  }
  return getPagesClientAssets().crossOrigin ?? "";
}

function getClientNonce(): string | undefined {
  if (typeof document === "undefined") return undefined;
  for (const selector of CLIENT_NONCE_SELECTORS) {
    const el = document.querySelector<HTMLElement>(selector);
    const nonce = el?.nonce || el?.getAttribute("nonce");
    if (nonce) return nonce;
  }
  return undefined;
}

function isStylesheetLinkedInHead(href: string): boolean {
  if (typeof document === "undefined") return false;
  let absHref: string | null = null;
  try {
    absHref = new URL(href, document.baseURI).href;
  } catch {
    // Ignore non-URL hrefs.
  }
  for (const link of document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    const raw = link.getAttribute("href");
    if (raw === href) return true;
    if (absHref && link.href === absHref) return true;
  }
  return false;
}

function findDevActiveCssStyle(href: string): HTMLStyleElement | null {
  if (typeof document === "undefined" || typeof document.head?.querySelectorAll !== "function") {
    return null;
  }
  const styles = document.head.querySelectorAll<HTMLStyleElement>("style[data-vinext-dev-css]");
  if (styles.length === 0) return null;
  let absHref: string | null = null;
  try {
    absHref = new URL(href, document.baseURI).href;
  } catch {
    // Ignore non-URL hrefs.
  }
  for (const style of styles) {
    const raw = style.getAttribute("data-vinext-dev-css");
    if (!raw) continue;
    if (raw === href) return style;
    if (absHref) {
      try {
        if (new URL(raw, document.baseURI).href === absHref) return style;
      } catch {
        // Ignore non-URL attributes.
      }
    }
  }
  return null;
}

function ensureImporterResourcesPrecedenceAnchor(nonce?: string): void {
  if (typeof document === "undefined") return;
  const nodes = document.head.querySelectorAll<HTMLElement>(
    'link[rel="stylesheet"][data-precedence],style[data-precedence]',
  );
  for (const node of nodes) {
    if (node.dataset.precedence === IMPORTER_RESOURCES_PRECEDENCE) return;
  }
  const anchor = document.createElement("style");
  anchor.setAttribute("data-precedence", IMPORTER_RESOURCES_PRECEDENCE);
  if (nonce) anchor.setAttribute("nonce", nonce);
  const firstPrecedence = nodes[0] ?? null;
  if (firstPrecedence) {
    firstPrecedence.before(anchor);
  } else {
    const firstDevStyle = document.head.querySelector<HTMLStyleElement>(
      "style[data-vinext-dev-css]",
    );
    if (firstDevStyle) {
      firstDevStyle.before(anchor);
    } else {
      document.head.appendChild(anchor);
    }
  }
}

/**
 * In dev mode, when `"use client"` components already injected `<style
 * data-vinext-dev-css>` elements into `<head>` before any `precedence="dynamic"`
 * node exists, anchor `dynamic` after the last dev `<style>` so dynamic
 * component CSS stays ordered after earlier client component styles.
 */
function ensureDynamicPrecedenceAnchorAfterDevStyles(nonce?: string): void {
  if (typeof document === "undefined") return;
  const devStyles = document.head.querySelectorAll<HTMLStyleElement>("style[data-vinext-dev-css]");
  if (devStyles.length === 0) return;
  if (
    document.head.querySelector(
      'link[rel="stylesheet"][data-precedence="dynamic"],style[data-precedence="dynamic"]',
    )
  ) {
    return;
  }
  const anchor = document.createElement("style");
  anchor.setAttribute("data-precedence", "dynamic");
  if (nonce) anchor.setAttribute("nonce", nonce);
  devStyles[devStyles.length - 1]!.after(anchor);
}

/**
 * If a dev `<style data-vinext-dev-css>` for a stylesheet required by this
 * dynamic boundary was appended after an existing `dynamic` precedence node
 * (e.g. a second dynamic boundary mounting after a `"use client"` component),
 * move that `<style>` ahead of the first `dynamic` node so this boundary's
 * subsequent dynamic stylesheets still override it.
 */
function ensureDevStyleBeforeDynamic(devStyle: HTMLStyleElement): void {
  if (typeof document === "undefined") return;
  const dynamicNodes = document.head.querySelectorAll<HTMLElement>(
    'link[rel="stylesheet"][data-precedence="dynamic"],style[data-precedence="dynamic"]',
  );
  if (dynamicNodes.length === 0) return;
  const lastDynamic = dynamicNodes[dynamicNodes.length - 1]!;
  if (lastDynamic.compareDocumentPosition(devStyle) & Node.DOCUMENT_POSITION_FOLLOWING) {
    dynamicNodes[0]!.before(devStyle);
  }
}

export function DynamicPreloadChunks(props: {
  moduleIds?: readonly string[];
  css?: readonly string[];
  sharedCss?: readonly string[];
  assets: "styles" | "scripts";
}) {
  const ssrNonce = useScriptNonce();
  const initialStylesheetHrefs = useInitialStylesheetHrefs();
  const isAppRouterTree = useIsAppRouterTree();
  const isClient = typeof window !== "undefined";

  const styleHrefs =
    props.assets === "styles" && (!isClient || isAppRouterTree)
      ? resolveDynamicStyleHrefs(props.moduleIds, props.css)
      : [];

  const sharedCssSet = new Set<string>();
  if (props.assets === "styles" && styleHrefs.length > 0) {
    if (props.sharedCss && props.sharedCss.length > 0) {
      for (const file of props.sharedCss) {
        if (!file) continue;
        sharedCssSet.add(formatVersionedStylesheetHref(file));
      }
    }
    if (!isClient || sharedCssSet.size === 0) {
      const crossEnvCssAssets = getCrossEnvCssAssets();
      if (crossEnvCssAssets && crossEnvCssAssets.length > 0) {
        for (const file of crossEnvCssAssets) {
          if (!file) continue;
          sharedCssSet.add(formatVersionedStylesheetHref(file));
        }
      }
    }
  }

  const styleEntriesKey = styleHrefs
    .map(
      (href) =>
        `${sharedCssSet.has(href) ? IMPORTER_RESOURCES_PRECEDENCE : "dynamic"}\u0001${href}`,
    )
    .join("\0");

  // Synchronously reconcile any un-precedenced `<link>` appended by Vite's
  // `__vitePreload` during an uncommitted render pass (removing duplicates, or
  // moving a link adopted in place by React's `acquireResource()` under
  // absolute `assetPrefix` into its precedence slot) before browser paint.
  React.useLayoutEffect(() => {
    if (isClient && isAppRouterTree && props.assets === "styles" && styleEntriesKey) {
      const entries = styleEntriesKey.split("\0").map((item) => {
        const sep = item.indexOf("\u0001");
        return { precedence: item.slice(0, sep), href: item.slice(sep + 1) };
      });
      reconcileDynamicStylesheetLinks(entries);
    }
  }, [isClient, isAppRouterTree, props.assets, styleEntriesKey]);

  if (isClient && !isAppRouterTree) return null;

  if (props.assets === "scripts") {
    // Modulepreload script hints are server-only.
    if (isClient) return null;
    const files = resolveDynamicPreloadFiles(props.moduleIds);
    if (files.length === 0) return null;
    const crossOrigin = getPagesClientAssets().crossOrigin ?? "";
    const preloadLinks: React.ReactNode[] = [];
    for (const file of files) {
      const assetHref = dynamicPreloadHref(file);
      if (!assetHref.endsWith(".js")) continue;
      // Unlike Next.js's webpack chunks, Vite's client chunks are ES modules and
      // are already hinted with modulepreload. Render the resource directly so
      // React hoists it into <head> while preserving the CSP nonce and low
      // fetch priority; matching the eager hint mode lets browsers reuse it.
      preloadLinks.push(
        React.createElement("link", {
          key: assetHref,
          rel: "modulepreload",
          href: assetHref,
          as: "script",
          crossOrigin,
          fetchPriority: "low",
          nonce: ssrNonce,
        }),
      );
    }
    return preloadLinks.length > 0
      ? React.createElement(React.Fragment, null, ...preloadLinks)
      : null;
  }

  if (styleHrefs.length === 0) return null;

  const nonce = ssrNonce ?? (isClient ? getClientNonce() : undefined);
  const crossOrigin = getClientCrossOrigin();
  const inlineCssManifest = !isClient ? globalThis.__VINEXT_INLINE_CSS__ : undefined;
  const inlineCovered = isClient ? getInlineStyleCoveredUrls() : null;

  const styleElements: React.ReactNode[] = [];
  for (const href of styleHrefs) {
    if (!isClient && initialStylesheetHrefs?.has(href)) continue;
    if (isClient && isCoveredByInlineStyle(href, inlineCovered)) continue;
    const precedence = sharedCssSet.has(href) ? IMPORTER_RESOURCES_PRECEDENCE : "dynamic";
    if (isClient) {
      const devStyle = findDevActiveCssStyle(href);
      if (devStyle) {
        if (precedence !== IMPORTER_RESOURCES_PRECEDENCE) {
          ensureDevStyleBeforeDynamic(devStyle);
        }
        continue;
      }
    }

    if (inlineCssManifest && !nonce) {
      const css = lookupInlineCss(inlineCssManifest, href);
      if (css !== null) {
        styleElements.push(React.createElement("style", { key: href, href, precedence }, css));
        continue;
      }
    }

    if (isClient) {
      // On client renders (including CSR error shells where createRoot(document)
      // clears non-stylesheet preload links from <head>), register the
      // stylesheet directly via ReactDOM.preinit() so React inserts the
      // `<link rel="stylesheet" data-precedence="...">` immediately in its
      // own precedence slot instead of suspending <Suspense> on a detached
      // `<link rel="preload">`.
      // Skip inserting precedence anchors when `href` is already linked in
      // `document.head` so normal SSR hydration (`hydrateRoot`) never mutates
      // `document.head` during render.
      if (!isStylesheetLinkedInHead(href)) {
        ensureImporterResourcesPrecedenceAnchor(nonce);
        if (precedence === "dynamic") {
          ensureDynamicPrecedenceAnchorAfterDevStyles(nonce);
        }
      }
      preinit(href, {
        as: "style",
        precedence,
        crossOrigin,
        nonce,
      });
    }

    styleElements.push(
      React.createElement("link", {
        key: href,
        rel: "stylesheet",
        href,
        crossOrigin,
        nonce,
        precedence,
      }),
    );
  }

  return styleElements.length > 0
    ? React.createElement(React.Fragment, null, ...styleElements)
    : null;
}
