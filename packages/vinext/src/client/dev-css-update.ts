/**
 * Dev-only CSS update wrapper for App Router client stylesheets.
 *
 * In App Router dev mode, React permanently owns Server Component stylesheets
 * (`data-precedence="vite-rsc/importer-resources"`) and `next/dynamic`
 * stylesheets (`data-precedence="dynamic"`) via `<link rel="stylesheet"
 * data-precedence="...">`. (By contrast, `data-precedence="vite-rsc/client-reference"`
 * links are temporary SSR links that `@vitejs/plugin-rsc`'s
 * `RemoveDuplicateServerCss` removes in `useEffect` after hydration, so those
 * must NOT suppress Vite's `<style data-vite-dev-id>` injection.)
 *
 * Because the dev server plugin passes Vite's own resolved module URL (`url`),
 * we match permanent React-managed `<link>` tags directly via their original
 * URL (stored in `data-vinext-css-url` across HMR reloads) without
 * re-implementing Vite's timestamp query stripping or installing a DOM
 * observer. When React permanently owns the stylesheet, we skip injecting a
 * duplicate `<style>`, and on HMR updates we reload that `<link>` in place
 * while cancelling any superseded in-flight reload to preserve cascade order.
 */
const OWNED_PRECEDENCE_LINK_SELECTOR =
  'link[rel="stylesheet"][data-precedence="vite-rsc/importer-resources"], link[rel="stylesheet"][data-precedence="dynamic"]';

type ReloadState = {
  /** Currently active stylesheet link in `<head>`. */
  activeLink: HTMLLinkElement;
  /** In-flight replacement link waiting to finish loading, if any. */
  pendingLink: HTMLLinkElement | null;
  /** Monotonic reload sequence used to ignore superseded load/error callbacks. */
  seq: number;
};

const reloadStateByUrl = new Map<string, ReloadState>();
let lastReloadTimestamp = 0;

function nextReloadTimestamp(): string {
  const now = Date.now();
  lastReloadTimestamp = now > lastReloadTimestamp ? now : lastReloadTimestamp + 1;
  return String(lastReloadTimestamp);
}

function resolveCanonicalCssUrl(href: string): string | null {
  try {
    const parsed = new URL(href, document.baseURI);
    parsed.searchParams.delete("t");
    return parsed.href;
  } catch {
    return null;
  }
}

function isPermanentOwnedPrecedence(precedence: string | null | undefined): boolean {
  return precedence === "vite-rsc/importer-resources" || precedence === "dynamic";
}

function getLinkCssUrl(link: HTMLLinkElement): string | null {
  return (
    link.dataset?.vinextCssUrl ??
    link.getAttribute("data-vinext-css-url") ??
    link.getAttribute("href")
  );
}

function findPrecedenceStylesheetLink(url: string): {
  link: HTMLLinkElement;
  precedence: string;
  targetKey: string;
} | null {
  if (typeof document === "undefined") return null;
  const targetKey = resolveCanonicalCssUrl(url);
  if (!targetKey) return null;

  for (const link of document.head.querySelectorAll<HTMLLinkElement>(
    OWNED_PRECEDENCE_LINK_SELECTOR,
  )) {
    // Defense-in-depth for environments/stubs that don't filter by CSS selector:
    // never match temporary `vite-rsc/client-reference` SSR links.
    const precedence = link.dataset?.precedence ?? link.getAttribute("data-precedence");
    if (!precedence || !isPermanentOwnedPrecedence(precedence)) {
      continue;
    }

    const rawHref = getLinkCssUrl(link);
    if (!rawHref) continue;
    if (resolveCanonicalCssUrl(rawHref) === targetKey) {
      return { link, precedence, targetKey };
    }
  }
  return null;
}

function reloadStylesheetLinkInPlace(
  ownedLink: HTMLLinkElement,
  url: string,
  targetKey: string,
): void {
  let nextHref: string;
  try {
    const parsed = new URL(url, document.baseURI);
    parsed.searchParams.set("t", nextReloadTimestamp());
    nextHref = parsed.pathname + parsed.search + parsed.hash;
  } catch {
    // Ignore unparseable URLs; leave the existing stylesheet link untouched.
    return;
  }

  const existing = reloadStateByUrl.get(targetKey);
  let state: ReloadState;
  if (
    existing &&
    existing.activeLink.isConnected !== false &&
    (existing.activeLink === ownedLink || existing.pendingLink === ownedLink)
  ) {
    state = existing;
  } else {
    if (existing?.pendingLink && existing.pendingLink.isConnected !== false) {
      existing.pendingLink.remove?.();
    }
    state = { activeLink: ownedLink, pendingLink: null, seq: 0 };
    reloadStateByUrl.set(targetKey, state);
  }

  // Cancel any superseded in-flight reload so rapid saves cannot leave an older
  // stylesheet positioned after a newer one or leak duplicate `<link>` tags.
  if (state.pendingLink) {
    state.pendingLink.remove?.();
    state.pendingLink = null;
  }

  const mySeq = ++state.seq;
  const anchor = state.activeLink;
  const replacement = anchor.cloneNode() as HTMLLinkElement;
  replacement.setAttribute("data-vinext-css-url", url);
  replacement.setAttribute("href", nextHref);
  state.pendingLink = replacement;

  const finish = () => {
    if (state.seq !== mySeq) return;
    anchor.remove();
    state.activeLink = replacement;
    state.pendingLink = null;
  };
  replacement.addEventListener("load", finish, { once: true });
  replacement.addEventListener("error", finish, { once: true });
  anchor.after(replacement);
}

export function updateAppDevStyle(
  id: string,
  css: string,
  url: string,
  isHmrUpdate: boolean,
  fallbackUpdateStyle: (id: string, css: string) => void,
): void {
  const match = findPrecedenceStylesheetLink(url);
  if (match) {
    // Vite's built-in `css-update` HMR handler already reloads RSC-owned
    // `vite-rsc/importer-resources` `<link>` tags in place; cloning them here
    // too would race with `css-update` and leave stale duplicate `<link>` tags.
    // Client-only `dynamic` `<link>` tags only receive `js-update`, so reload
    // those in place here.
    if (isHmrUpdate && match.precedence === "dynamic") {
      reloadStylesheetLinkInPlace(match.link, url, match.targetKey);
    }
    return;
  }
  const targetKey = typeof document !== "undefined" ? resolveCanonicalCssUrl(url) : null;
  if (targetKey) {
    reloadStateByUrl.delete(targetKey);
  }
  const existingStyles =
    typeof document !== "undefined" &&
    document.head &&
    typeof document.head.querySelectorAll === "function"
      ? new Set(document.head.querySelectorAll<HTMLStyleElement>("style"))
      : null;
  fallbackUpdateStyle(id, css);
  if (existingStyles && document.head) {
    for (const style of document.head.querySelectorAll<HTMLStyleElement>("style")) {
      if (existingStyles.has(style)) continue;
      style.setAttribute("data-vinext-dev-css", url);
    }
  }
}
