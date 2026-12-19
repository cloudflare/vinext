"use client";

/// <reference types="react/canary" />
/// <reference types="react-dom/canary" />

import * as React from "react";
import {
  consumeAppRouterScrollIntent,
  getPendingAppRouterScrollIntent,
  markAppRouterScrollIntentHeldForPage,
  markAppRouterScrollIntentRouteScrolled,
} from "./app-router-scroll-state.js";
import { disableSmoothScrollDuringRouteTransition } from "./disable-smooth-scroll.js";
import { decodeHashFragment } from "./hash-scroll.js";

const AppRouterScrollCommitContext = React.createContext<number | null>(null);

// Ported from Next.js (InnerScrollHandler and its helpers):
// packages/next/src/client/components/layout-router.tsx
// https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/layout-router.tsx
//
// vercel/next.js#95602 removed the legacy findDOMNode-based handler
// (InnerScrollAndFocusHandlerOld). The Fragment-ref handler below is the only
// App Router scroll handler in Next.js: it measures the route content through
// a Fragment ref, skips nothing by position, and leaves focus untouched.

type ScrollTargetState = "no-client-rects" | "in-viewport" | "out-of-viewport";

/**
 * Resolve the root scroll padding used as the top of the usable viewport.
 *
 * Ported from Next.js layout-router.tsx (`getScrollPaddingTopInPixels`):
 * computed lengths serialize as pixels, but percentages remain relative to
 * the scrollport. Values that still contain unresolved CSS math keep the
 * previous boundary of 0.
 */
function getScrollPaddingTopInPixels(htmlElement: HTMLElement, viewportHeight: number): number {
  const scrollPaddingTop = getComputedStyle(htmlElement).scrollPaddingTop;
  const value = Number.parseFloat(scrollPaddingTop);

  if (!Number.isFinite(value) || value < 0) {
    return 0;
  }

  if (scrollPaddingTop.endsWith("px")) {
    return value;
  }

  if (scrollPaddingTop.endsWith("%")) {
    return (value / 100) * viewportHeight;
  }

  return 0;
}

/**
 * Check where the top edge of the route content is relative to the usable
 * viewport: below the root `scroll-padding-top` (e.g. a sticky header) and
 * above the viewport bottom. The padding is read lazily, only once the
 * content has client rects.
 */
function getScrollTargetState(
  instance: React.FragmentInstance,
  viewportHeight: number,
  getScrollPaddingTop: () => number,
): ScrollTargetState {
  const rects = instance.getClientRects();
  if (rects.length === 0) {
    return "no-client-rects";
  }

  let elementTop = Number.POSITIVE_INFINITY;
  for (const rect of rects) {
    if (rect.top < elementTop) {
      elementTop = rect.top;
    }
  }

  return elementTop >= getScrollPaddingTop() && elementTop <= viewportHeight
    ? "in-viewport"
    : "out-of-viewport";
}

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
function getHashFragmentDomNode(hashFragment: string): Element | null {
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

function handlePotentialScroll(
  instance: React.FragmentInstance | null,
  commitId: number | null,
  isLeaf: boolean,
): void {
  const intent = getPendingAppRouterScrollIntent();
  if (intent === null) return;
  if (commitId === null || intent.commitId !== commitId) return;

  // A navigation has two scroll intents: scrolling the new route into view,
  // and scrolling to the hash target. Usually both are handled at once. But
  // when the page is still suspended below a loading boundary, the route
  // scrolls into view first and the hash stays pending until its target
  // mounts.
  const hashFragment =
    intent.hash === null
      ? ""
      : decodeHashFragment(intent.hash.startsWith("#") ? intent.hash.slice(1) : intent.hash);

  if (hashFragment !== "") {
    const hashTarget = getHashFragmentDomNode(hashFragment);
    if (hashTarget !== null) {
      if (consumeAppRouterScrollIntent(intent, commitId) === null) return;
      disableSmoothScrollDuringRouteTransition(() => {
        hashTarget.scrollIntoView();
      });
      return;
    }

    if (isLeaf) {
      // No rendered hash target was found at Next.js' leaf segment. Drop the
      // scroll intent rather than falling back to the route content.
      consumeAppRouterScrollIntent(intent, commitId);
      return;
    }

    // The hash target may be inside the page, which hasn't mounted yet.
    // Scroll the route into view as if there were no hash, once, and leave
    // the hash pending even if the user scrolls the fallback meanwhile.
    if (intent.routeScrolled) return;
  }

  if (instance === null) return;

  disableSmoothScrollDuringRouteTransition(() => {
    const htmlElement = document.documentElement;
    // Reading `clientHeight` forces a reflow, and it won't change here.
    const viewportHeight = htmlElement.clientHeight;
    let scrollPaddingTop: number | null = null;
    const getScrollPaddingTop = () => {
      // Resolved once, after the geometry read, and reused for the second check.
      scrollPaddingTop ??= getScrollPaddingTopInPixels(htmlElement, viewportHeight);
      return scrollPaddingTop;
    };
    const initialTargetState = getScrollTargetState(instance, viewportHeight, getScrollPaddingTop);

    // An empty Fragment is not a scroll target. Without a hash, leave the
    // intent pending so the post-navigation fallback in next/navigation
    // handles it. With a hash, this target is an ancestor of the suspended
    // page (a leaf returned above): like Next.js, keep the hash pending for
    // the page, away from that fallback.
    if (initialTargetState === "no-client-rects") {
      if (hashFragment !== "") {
        markAppRouterScrollIntentHeldForPage(intent, commitId);
      }
      return;
    }

    // Mark as scrolled so nothing else scrolls for this navigation, keeping
    // a pending hash for the page. Like Next.js, focus is left untouched.
    const marked =
      hashFragment === ""
        ? consumeAppRouterScrollIntent(intent, commitId) !== null
        : markAppRouterScrollIntentRouteScrolled(intent, commitId);
    if (!marked) return;

    if (initialTargetState === "in-viewport") {
      return;
    }

    // Scroll to the top of the document first. `scrollIntoView()` on <html>
    // would also scroll horizontally, so only reset the vertical position.
    htmlElement.scrollTop = 0;

    if (getScrollTargetState(instance, viewportHeight, getScrollPaddingTop) === "out-of-viewport") {
      instance.scrollIntoView();
    }
  });
}

type AppRouterScrollLeafRegistry = {
  // Records a mounted page and runs the handler again; returns the unmount.
  mountLeaf: () => () => void;
  schedulePotentialScroll: () => void;
};

const AppRouterScrollLeafContext = React.createContext<AppRouterScrollLeafRegistry | null>(null);

function AppRouterScrollTargetInner({
  children,
  commitId,
  wrapsLeafLoadingBoundary,
}: {
  children: React.ReactNode;
  commitId: number | null;
  wrapsLeafLoadingBoundary: boolean;
}) {
  const childrenRef = React.useRef<React.FragmentInstance>(null);
  const scheduledRef = React.useRef<object | null>(null);
  const propsRef = React.useRef({ commitId, wrapsLeafLoadingBoundary });

  const [leafRegistry] = React.useState<AppRouterScrollLeafRegistry>(() => {
    let mountedLeaves = 0;
    const registry: AppRouterScrollLeafRegistry = {
      mountLeaf: () => {
        mountedLeaves += 1;
        registry.schedulePotentialScroll();
        return () => {
          mountedLeaves -= 1;
        };
      },
      // The scroll waits for a microtask so it runs once the whole commit
      // has been applied, and only for the latest commit this target saw.
      schedulePotentialScroll: () => {
        const scheduled = {};
        scheduledRef.current = scheduled;
        queueMicrotask(() => {
          if (scheduledRef.current !== scheduled) return;
          const props = propsRef.current;
          // Next.js runs a handler per segment. Here the page is Next.js'
          // leaf segment: until it mounts, this target acts as an ancestor
          // handler. When loading.tsx sits beside page.tsx, Next.js' leaf
          // handler wraps that loading boundary, so this target is the leaf.
          handlePotentialScroll(
            childrenRef.current,
            props.commitId,
            props.wrapsLeafLoadingBoundary || mountedLeaves > 0,
          );
        });
      },
    };
    return registry;
  });

  // Runs on every commit, like Next.js.
  React.useLayoutEffect(() => {
    propsRef.current = { commitId, wrapsLeafLoadingBoundary };
    leafRegistry.schedulePotentialScroll();
  });

  React.useLayoutEffect(
    () => () => {
      scheduledRef.current = null;
    },
    [],
  );

  return (
    <AppRouterScrollLeafContext.Provider value={leafRegistry}>
      <React.Fragment ref={childrenRef}>{children}</React.Fragment>
    </AppRouterScrollLeafContext.Provider>
  );
}

/**
 * Wraps the page content, inside its loading boundaries. When a suspended page
 * mounts, it runs the scroll target's handler again, as Next.js' leaf scroll
 * handler does when it mounts, so a pending hash target can be scrolled to.
 */
export function AppRouterScrollLeaf({ children }: { children?: React.ReactNode }) {
  const leafRegistry = React.useContext(AppRouterScrollLeafContext);

  React.useLayoutEffect(() => leafRegistry?.mountLeaf(), [leafRegistry]);

  return <>{children}</>;
}

export function AppRouterScrollCommitProvider({
  children,
  commitId,
}: {
  children?: React.ReactNode;
  commitId: number | null;
}) {
  return (
    <AppRouterScrollCommitContext.Provider value={commitId}>
      {children}
    </AppRouterScrollCommitContext.Provider>
  );
}

/**
 * The id of the committed route tree (the browser entry's renderId): it
 * changes each time a navigation commits. Null outside the App Router's tree.
 */
export function useAppRouterCommitId(): number | null {
  return React.useContext(AppRouterScrollCommitContext);
}

export function AppRouterScrollTarget({
  children,
  wrapsLeafLoadingBoundary = false,
}: {
  children: React.ReactNode;
  wrapsLeafLoadingBoundary?: boolean;
}) {
  const commitId = React.useContext(AppRouterScrollCommitContext);
  return (
    <AppRouterScrollTargetInner
      commitId={commitId}
      wrapsLeafLoadingBoundary={wrapsLeafLoadingBoundary}
    >
      {children}
    </AppRouterScrollTargetInner>
  );
}
