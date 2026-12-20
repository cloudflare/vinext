"use client";

import * as React from "react";
import * as ReactDOM from "react-dom";
import {
  consumeAppRouterScrollIntent,
  getPendingAppRouterScrollIntent,
  markAppRouterScrollIntentHeadHoisted,
} from "./app-router-scroll-state.js";
import { disableSmoothScrollDuringRouteTransition } from "./disable-smooth-scroll.js";
import { decodeHashFragment } from "./hash-scroll.js";

const AppRouterScrollCommitContext = React.createContext<number | null>(null);
const reactDomInternalsKey = "__DOM_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE";
const rectProperties = ["bottom", "height", "left", "right", "top", "width", "x", "y"] as const;

function readFindDOMNode(): ((instance: React.ReactInstance | null | undefined) => unknown) | null {
  const internals = Reflect.get(ReactDOM, reactDomInternalsKey);
  if (typeof internals !== "object" || internals === null) {
    return null;
  }

  const findDOMNode = Reflect.get(internals, "findDOMNode");
  return typeof findDOMNode === "function" ? findDOMNode : null;
}

function findDOMNode(instance: React.ReactInstance | null | undefined): Element | Text | null {
  if (typeof window === "undefined") return null;

  const findDOMNodeImpl = readFindDOMNode();
  if (!findDOMNodeImpl) return null;

  const node = findDOMNodeImpl(instance);
  return node instanceof Element || node instanceof Text ? node : null;
}

function shouldSkipElement(element: HTMLElement): boolean {
  const position = getComputedStyle(element).position;
  if (position === "fixed" || position === "sticky") {
    return true;
  }

  const rect = element.getBoundingClientRect();
  return rectProperties.every((property) => rect[property] === 0);
}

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
 * Whether the element's top edge sits in the usable viewport: below the root
 * `scroll-padding-top` (e.g. a sticky header) and above the viewport bottom.
 * The padding is read lazily, only once the element has client rects.
 */
function topOfElementInViewport(
  element: HTMLElement,
  viewportHeight: number,
  getScrollPaddingTop: () => number,
): boolean {
  const rects = element.getClientRects();
  if (rects.length === 0) {
    return false;
  }

  let elementTop = Number.POSITIVE_INFINITY;
  for (const rect of rects) {
    if (rect.top < elementTop) {
      elementTop = rect.top;
    }
  }

  return elementTop >= getScrollPaddingTop() && elementTop <= viewportHeight;
}

function getHashFragmentDomNode(hash: string): Element | null {
  const fragment = decodeHashFragment(hash.startsWith("#") ? hash.slice(1) : hash);
  if (fragment === "top") {
    return document.body;
  }

  return document.getElementById(fragment) ?? document.getElementsByName(fragment)[0] ?? null;
}

function isInDocumentHead(node: Element | Text): boolean {
  const head = node.ownerDocument?.head;
  return head != null && head.contains(node);
}

type NextScrollTarget = { kind: "element"; element: HTMLElement } | null;

function findNextScrollTarget(node: Element | Text | null): NextScrollTarget {
  if (!(node instanceof Element)) {
    return null;
  }

  if (isInDocumentHead(node)) {
    return null;
  }

  let target: Element = node;
  while (!(target instanceof HTMLElement) || shouldSkipElement(target)) {
    if (target.nextElementSibling === null) {
      return null;
    }
    target = target.nextElementSibling;
  }

  return { kind: "element", element: target };
}

function scrollToElement(target: HTMLElement, hash: string | null): void {
  if (hash !== null) {
    target.scrollIntoView({ behavior: "auto" });
    return;
  }

  const htmlElement = document.documentElement;
  // Reading clientHeight forces layout; it won't change during this function.
  const viewportHeight = htmlElement.clientHeight;
  let scrollPaddingTop: number | null = null;
  const getScrollPaddingTop = () => {
    // Resolved once, after the geometry read, and reused for the second check.
    scrollPaddingTop ??= getScrollPaddingTopInPixels(htmlElement, viewportHeight);
    return scrollPaddingTop;
  };

  if (topOfElementInViewport(target, viewportHeight, getScrollPaddingTop)) {
    return;
  }

  htmlElement.scrollTop = 0;

  if (!topOfElementInViewport(target, viewportHeight, getScrollPaddingTop)) {
    target.scrollIntoView({ behavior: "auto", block: "start", inline: "nearest" });
  }
}

// The inner component must stay a class: findDOMNode() needs a mounted
// class instance to locate the first DOM node rendered by the children
// without introducing a wrapper element. The outer AppRouterScrollTarget
// function component reads context and delegates here; only the inner
// class retains wrapperless targeting.
export class AppRouterScrollTargetInner extends React.Component<{
  children: React.ReactNode;
  commitId: number | null;
}> {
  scheduledCommitId: number | null = null;

  schedulePotentialScroll = () => {
    const commitId = this.props.commitId;
    this.scheduledCommitId = commitId;
    queueMicrotask(() => {
      if (this.scheduledCommitId !== commitId) return;
      this.handlePotentialScroll();
    });
  };

  handlePotentialScroll = () => {
    const intent = getPendingAppRouterScrollIntent();
    if (intent === null) return;
    if (this.props.commitId === null || intent.commitId !== this.props.commitId) return;

    let node: Element | Text | null;
    if (intent.hash !== null) {
      node = getHashFragmentDomNode(intent.hash);
    } else {
      node = null;
    }
    if (node === null) {
      // oxlint-disable-next-line react/no-find-dom-node -- Next's default App Router scroll handler targets wrapperless route content after commit.
      node = findDOMNode(this);

      const headElement = node instanceof Element ? node : node?.parentElement;
      if (
        node !== null &&
        headElement != null &&
        isInDocumentHead(node) &&
        !intent.headElements?.has(headElement)
      ) {
        // React hoisted this navigation's first route DOM node into <head>
        // (e.g. a newly introduced precedence-ordered stylesheet rendered as
        // the page's first child). Next's old App Router scroll handler walks
        // the head siblings, finds nothing scrollable, and gives up without
        // scrolling. A stylesheet that was already present before navigation
        // is not the target route's newly hoisted child, so let the document-top
        // fallback handle that case.
        markAppRouterScrollIntentHeadHoisted(intent, this.props.commitId);
        return;
      }
    }

    const next = findNextScrollTarget(node);
    if (next === null) return;
    const target = next.element;

    const consumed = consumeAppRouterScrollIntent(intent, this.props.commitId);
    if (consumed === null) return;

    disableSmoothScrollDuringRouteTransition(() => {
      scrollToElement(target, consumed.hash);
    });
    target.focus();
  };

  componentDidMount() {
    this.schedulePotentialScroll();
  }

  componentDidUpdate() {
    this.schedulePotentialScroll();
  }

  componentWillUnmount() {
    this.scheduledCommitId = null;
  }

  render() {
    return this.props.children;
  }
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
