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
import { ElementsContext } from "./slot.js";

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

function topOfElementInViewport(element: HTMLElement, viewportHeight: number): boolean {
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

  return elementTop >= 0 && elementTop <= viewportHeight;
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
  const viewportHeight = htmlElement.clientHeight;

  if (topOfElementInViewport(target, viewportHeight)) {
    return;
  }

  htmlElement.scrollTop = 0;

  if (!topOfElementInViewport(target, viewportHeight)) {
    target.scrollIntoView({ behavior: "auto", block: "start", inline: "nearest" });
  }
}

const NO_ELEMENT = Symbol("vinext.scroll-target.no-element");

// The inner component must stay a class: findDOMNode() needs a mounted
// class instance to locate the first DOM node rendered by the children
// without introducing a wrapper element. The outer AppRouterScrollTarget
// function component reads context and delegates here; only the inner
// class retains wrapperless targeting.
export class AppRouterScrollTargetInner extends React.Component<{
  children: React.ReactNode;
  commitId: number | null;
  /**
   * The element of the slot this target wraps. A commit that keeps the
   * previous element (a slot the payload left out) didn't render that segment,
   * so as in Next.js it can't take the navigation's scroll.
   */
  element?: unknown;
  /**
   * Whether taking the scroll also focuses the target. A parallel slot's
   * target leaves focus where it is, as Next.js 16.4.6 does for every segment.
   */
  focus?: boolean;
}> {
  scheduledCommitId: number | null = null;
  trackedCommitId: number | null = null;
  trackedElement: unknown = NO_ELEMENT;
  rendersNewElement = true;

  trackElement() {
    if (!("element" in this.props)) return;
    const { commitId, element } = this.props;
    if (commitId !== this.trackedCommitId) {
      this.trackedCommitId = commitId;
      this.rendersNewElement = element !== this.trackedElement;
    } else if (element !== this.trackedElement) {
      this.rendersNewElement = true;
    }
    this.trackedElement = element;
  }

  schedulePotentialScroll = () => {
    this.trackElement();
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
    // Leave the scroll to a segment this navigation rendered.
    if (!this.rendersNewElement) return;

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
    if (this.props.focus !== false) target.focus();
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

export function AppRouterScrollTarget({
  children,
  focus,
  slotId,
}: {
  children: React.ReactNode;
  /** Whether taking the scroll also focuses the target. Defaults to true. */
  focus?: boolean;
  /** The slot whose element this target wraps. */
  slotId?: string;
}) {
  const commitId = React.useContext(AppRouterScrollCommitContext);
  const elements = React.useContext(ElementsContext);
  if (slotId === undefined) {
    return (
      <AppRouterScrollTargetInner commitId={commitId} focus={focus}>
        {children}
      </AppRouterScrollTargetInner>
    );
  }
  return (
    <AppRouterScrollTargetInner commitId={commitId} element={elements[slotId]} focus={focus}>
      {children}
    </AppRouterScrollTargetInner>
  );
}
