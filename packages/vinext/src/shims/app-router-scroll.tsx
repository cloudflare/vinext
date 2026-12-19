"use client";

/// <reference types="react/canary" />
/// <reference types="react-dom/canary" />

import * as React from "react";
import {
  consumeAppRouterScrollIntent,
  getPendingAppRouterScrollIntent,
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
): void {
  const intent = getPendingAppRouterScrollIntent();
  if (intent === null) return;
  if (commitId === null || intent.commitId !== commitId) return;

  const hashFragment =
    intent.hash === null
      ? ""
      : decodeHashFragment(intent.hash.startsWith("#") ? intent.hash.slice(1) : intent.hash);

  if (hashFragment !== "") {
    const hashTarget = getHashFragmentDomNode(hashFragment);
    // This target wraps the page segment, which is Next.js' leaf segment. When
    // no rendered hash target exists there, Next.js drops the scroll intent
    // instead of falling back to the route content.
    if (consumeAppRouterScrollIntent(intent, commitId) === null) return;
    if (hashTarget !== null) {
      disableSmoothScrollDuringRouteTransition(() => {
        hashTarget.scrollIntoView();
      });
    }
    return;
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

    // An empty Fragment is not a scroll target. Leave the intent pending so
    // the post-navigation fallback in next/navigation handles it.
    if (initialTargetState === "no-client-rects") {
      return;
    }

    // Mark as scrolled so nothing else scrolls for this navigation. Like
    // Next.js, focus is intentionally left untouched.
    if (consumeAppRouterScrollIntent(intent, commitId) === null) return;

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

function AppRouterScrollTargetInner({
  children,
  commitId,
}: {
  children: React.ReactNode;
  commitId: number | null;
}) {
  const childrenRef = React.useRef<React.FragmentInstance>(null);
  const scheduledRef = React.useRef<object | null>(null);

  // Runs on every commit, like Next.js. The scroll itself waits for a
  // microtask so it runs once the whole navigation commit has been applied,
  // and only for the latest commit this target saw.
  React.useLayoutEffect(() => {
    const scheduled = {};
    scheduledRef.current = scheduled;
    queueMicrotask(() => {
      if (scheduledRef.current !== scheduled) return;
      handlePotentialScroll(childrenRef.current, commitId);
    });
  });

  React.useLayoutEffect(
    () => () => {
      scheduledRef.current = null;
    },
    [],
  );

  return <React.Fragment ref={childrenRef}>{children}</React.Fragment>;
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

export function AppRouterScrollTarget({ children }: { children: React.ReactNode }) {
  const commitId = React.useContext(AppRouterScrollCommitContext);
  return <AppRouterScrollTargetInner commitId={commitId}>{children}</AppRouterScrollTargetInner>;
}
