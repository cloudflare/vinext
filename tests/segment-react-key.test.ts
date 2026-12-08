import { createElement, Fragment, Suspense, use, type ReactNode } from "react";
import { resume } from "react-dom/server.node";
import { prerender } from "react-dom/static.node";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { getSegmentReactKey } from "../packages/vinext/src/shims/internal/segment-react-key.js";
import { SegmentKeyBoundary } from "../packages/vinext/src/shims/slot.js";
import {
  resolveAppPageRouteStateKey,
  resolveAppPageSemanticSegmentStateKey,
} from "../packages/vinext/src/server/app-page-segment-state.js";

// Ported in spirit from vercel/next.js#98944 (create-segment-key.ts and
// create-segment-key.browser.ts): the server keys a segment by its structure,
// the browser by its values. The unit tests run without a `window`, as the
// server renders, so these read the server's structural keys.
const serverSegmentKey = (stateKey: string): string => getSegmentReactKey(stateKey);

describe("structural segment keys on the server", () => {
  it("drops the value of each kind of dynamic segment", () => {
    expect(serverSegmentKey("slug|hello|d")).toBe("slug|d");
    expect(serverSegmentKey("rest|a/b%2Fc|c")).toBe("rest|c");
    expect(serverSegmentKey("rest||oc")).toBe("rest|oc");
    expect(serverSegmentKey("slug|%5Bslug%5D|d")).toBe("slug|d");
  });

  it("keeps static segments, route groups and empty keys", () => {
    expect(serverSegmentKey("blog")).toBe("blog");
    expect(serverSegmentKey("(marketing)")).toBe("(marketing)");
    expect(serverSegmentKey("")).toBe("");
    expect(serverSegmentKey(JSON.stringify(["blog", "about"]))).toBe(
      JSON.stringify(["blog", "about"]),
    );
  });

  it("gives a route the same key for any of its params' values", () => {
    const segments = ["[locale]", "blog", "[slug]"];
    const shell = resolveAppPageRouteStateKey(segments, {
      locale: "en",
      slug: "%5Bslug%5D",
    });
    const request = resolveAppPageRouteStateKey(segments, { locale: "en", slug: "caf%C3%A9" });

    expect(shell).not.toBe(request);
    expect(serverSegmentKey(shell)).toBe(serverSegmentKey(request));
    expect(serverSegmentKey(request)).toBe(
      JSON.stringify(["locale|d", "blog", "slug|d"]),
    );
  });

  it("rewrites keys nested in JSON arrays at any depth, nulls included", () => {
    // A page entry's BFCache identity nests the route state key as a string.
    const identity = JSON.stringify([
      "page",
      "page:/:locale/blog/:slug",
      JSON.stringify(["locale|en|d", "blog", "slug|%5Bslug%5D|d"]),
      null,
    ]);

    expect(JSON.parse(serverSegmentKey(identity))).toEqual([
      "page",
      "page:/:locale/blog/:slug",
      JSON.stringify(["locale|d", "blog", "slug|d"]),
      null,
    ]);
  });

  it("keeps an intercepted segment's marker", () => {
    const intercepted = resolveAppPageSemanticSegmentStateKey(
      { marker: "(..)", paramSource: "route", segment: "[id]" },
      { id: "42" },
    );

    expect(serverSegmentKey(intercepted)).toBe(JSON.stringify(["(..)", "id|d"]));
  });

  it("leaves a string that only looks like a JSON array alone", () => {
    expect(serverSegmentKey("[not json")).toBe("[not json");
  });
});

describe("getSegmentReactKey", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keys structurally on the server", () => {
    expect(typeof window).toBe("undefined");
    expect(getSegmentReactKey("slug|hello|d")).toBe("slug|d");
    expect(getSegmentReactKey(undefined)).toBeUndefined();
  });

  it("keys by the concrete values in the browser", () => {
    vi.stubGlobal("window", {});
    expect(getSegmentReactKey("slug|hello|d")).toBe("slug|hello|d");
    expect(getSegmentReactKey(JSON.stringify(["slug|hello|d"]))).toBe(
      JSON.stringify(["slug|hello|d"]),
    );
  });
});

describe("resuming a fallback shell's segments", () => {
  const RESUME_MISMATCH = "Couldn't find all resumable slots by key/index during replaying";

  // A dynamic hole: pending while the shell prerenders, the request's value
  // once it resumes.
  function Hole({ value }: { value: string | null }) {
    if (value === null) use(new Promise<never>(() => {}));
    return createElement("p", null, `post:${value}`);
  }

  type KeyedSegment = (props: { children: ReactNode; stateKey: string }) => ReactNode;

  // vinext's fix: the key is set by a client component, structural on the server.
  const viaSegmentKeyBoundary: KeyedSegment = ({ children, stateKey }) =>
    createElement(SegmentKeyBoundary, { segmentKey: stateKey }, children);
  // The bug: a server component's key, which travels in Flight with its values.
  const viaConcreteKey: KeyedSegment = ({ children, stateKey }) =>
    createElement(Fragment, { key: stateKey }, children);

  function page(keyed: KeyedSegment, slug: string, value: string | null) {
    const stateKey = resolveAppPageRouteStateKey(["blog", "[slug]"], { slug });
    return createElement(
      "main",
      null,
      createElement(
        keyed,
        { stateKey },
        createElement(
          Suspense,
          { fallback: createElement("p", null, "loading") },
          createElement(Hole, { value }),
        ),
      ),
    );
  }

  async function prerenderShell(keyed: KeyedSegment): Promise<unknown> {
    const controller = new AbortController();
    // Fallback params render their placeholders, as the build's shell does.
    const pending = prerender(page(keyed, "%5Bslug%5D", null), {
      signal: controller.signal,
      onError() {},
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    controller.abort();
    const { prelude, postponed } = await pending;
    await new Response(prelude).text();
    expect(postponed).not.toBeNull();
    // The shell's postponed state is stored as JSON.
    return JSON.parse(JSON.stringify(postponed));
  }

  async function resumeShell(keyed: KeyedSegment, postponed: unknown) {
    const errors: string[] = [];
    const stream = await resume(
      page(keyed, "hello", "hello"),
      postponed as Parameters<typeof resume>[1],
      {
        onError(error) {
          errors.push(error instanceof Error ? error.message : String(error));
        },
      },
    );
    return { errors, html: await new Response(stream).text() };
  }

  it("resumes the holes of a shell prerendered with placeholder params", async () => {
    const postponed = await prerenderShell(viaSegmentKeyBoundary);
    const { errors, html } = await resumeShell(viaSegmentKeyBoundary, postponed);

    expect(errors).toEqual([]);
    expect(html).toContain("post:hello");
  });

  it("falls back to client rendering when the key holds the param's value", async () => {
    // The control: without structural keys the request's tree doesn't match
    // the shell's, which is the bug vercel/next.js#98944 fixed.
    const postponed = await prerenderShell(viaConcreteKey);
    const { errors } = await resumeShell(viaConcreteKey, postponed);

    expect(errors.some((message) => message.includes(RESUME_MISMATCH))).toBe(true);
  });
});
