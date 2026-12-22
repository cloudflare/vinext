import { disableSmoothScrollDuringRouteTransition } from "./disable-smooth-scroll.js";

export function decodeHashFragment(fragment: string): string {
  try {
    return decodeURIComponent(fragment);
  } catch {
    // Malformed percent escapes cannot be decoded; keep navigation alive and
    // attempt browser-style matching against the raw fragment.
    return fragment;
  }
}

// Ported from Next.js (`isRenderedHashTarget` and `getHashFragmentDomNode`):
// packages/next/src/client/components/layout-router.tsx
function isRenderedHashTarget(element: Element): boolean {
  // A segment kept in a hidden <Activity> is `display: none`. Prefer
  // `checkVisibility()` so empty inline anchors (`<a id="section" />`) still
  // match while hidden subtrees are skipped.
  if (typeof element.checkVisibility === "function") {
    return element.checkVisibility();
  }
  return element.getClientRects().length > 0;
}

/**
 * Find the rendered DOM node for a decoded hash fragment: `top` is the top of
 * the page, otherwise the first rendered element with that id, then the first
 * rendered element with that name.
 */
export function getHashFragmentDomNode(hashFragment: string): Element | null {
  if (hashFragment === "top") {
    return document.body;
  }

  const byId = document.getElementById(hashFragment);
  if (byId !== null) {
    if (isRenderedHashTarget(byId)) {
      return byId;
    }
    if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
      const matches = document.querySelectorAll(`#${CSS.escape(hashFragment)}`);
      for (const match of matches) {
        if (isRenderedHashTarget(match)) {
          return match;
        }
      }
    }
  }

  for (const match of document.getElementsByName(hashFragment)) {
    if (isRenderedHashTarget(match)) {
      return match;
    }
  }

  return null;
}

/**
 * Scroll an App Router hash navigation to its rendered target.
 *
 * Next.js handles a hash-only navigation in the same `InnerScrollHandler` as a
 * cross-route one (app-router-state.ts gives it a fresh, forced `ScrollRef`),
 * and the leaf segment drops the intent when no rendered target exists:
 * packages/next/src/client/components/layout-router.tsx. So a missing target
 * leaves the scroll position where it is, rather than scrolling to the top.
 */
export function scrollToAppRouterHashTarget(hash: string): void {
  const fragment = decodeHashFragment(hash.startsWith("#") ? hash.slice(1) : hash);

  if (fragment === "" || fragment === "top") {
    window.scrollTo(0, 0);
    return;
  }

  getHashFragmentDomNode(fragment)?.scrollIntoView({ behavior: "auto" });
}

export function scrollToHashTarget(hash: string): void {
  const fragment = decodeHashFragment(hash.startsWith("#") ? hash.slice(1) : hash);

  if (fragment === "" || fragment === "top") {
    window.scrollTo(0, 0);
    return;
  }

  const idElement = document.getElementById(fragment);
  if (idElement) {
    idElement.scrollIntoView({ behavior: "auto" });
    return;
  }

  const namedElement = document.getElementsByName(fragment)[0];
  if (namedElement) {
    namedElement.scrollIntoView({ behavior: "auto" });
    return;
  }

  window.scrollTo(0, 0);
}

export function scrollToHashTargetOnNextFrame(hash: string, shouldScroll?: () => boolean): void {
  requestAnimationFrame(() => {
    if (shouldScroll && !shouldScroll()) return;
    scrollToHashTarget(hash);
  });
}

export function retryScrollTo(
  x: number,
  y: number,
  opts?: { minFrames?: number; shouldContinue?: () => boolean },
): void {
  const minFrames = opts?.minFrames ?? 0;
  const shouldContinue = opts?.shouldContinue ?? (() => true);
  let attempts = 0;
  const restore = () => {
    if (!shouldContinue()) return;
    disableSmoothScrollDuringRouteTransition(() => window.scrollTo(x, y));
    const reachedTarget = Math.abs(window.scrollY - y) <= 1;
    if (!shouldContinue() || (reachedTarget && attempts >= minFrames) || attempts >= 60) {
      return;
    }
    attempts += 1;
    requestAnimationFrame(restore);
  };
  restore();
}
