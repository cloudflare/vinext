/**
 * Error boundary unit tests.
 *
 * Tests the ErrorBoundary, NotFoundBoundary, ForbiddenBoundary, and
 * UnauthorizedBoundary components that handle error.tsx, not-found.tsx,
 * forbidden.tsx, and unauthorized.tsx rendering in the App Router.
 * Verifies correct digest handling, error propagation, and reset behavior.
 *
 * Ported from Next.js: test/e2e/app-dir/error-boundary/error-boundary.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/error-boundary/error-boundary.test.ts
 */
import { afterEach, describe, it, expect, beforeAll, vi } from "vite-plus/test";

// Mock next/navigation since it's a virtual module provided by the vinext plugin.
// We only need usePathname for the NotFoundBoundary wrapper, not for the static
// getDerivedStateFromError methods we're testing.
vi.mock("next/navigation", () => ({
  usePathname: () => "/",
}));
// The error boundary is primarily a client-side component.
//
// Verified against Next.js source:
// - packages/next/src/client/components/error-boundary.tsx
// - packages/next/src/client/components/navigation.ts
//
// Next.js keeps pathname reset fallback in the boundary implementation, while
// segment remounts provide the App Router's preferred reset owner. These tests
// lock both paths.

type ErrorBoundaryInnerConstructor = {
  getDerivedStateFromError(error: unknown): Partial<{
    error: { thrownValue: unknown } | null;
    previousPathname: string;
  }>;
  getDerivedStateFromProps(
    props: {
      children: React.ReactNode;
      fallback: React.ComponentType<{ error: unknown; reset: () => void }>;
      pathname: string;
      resetKey?: string | null;
    },
    state: {
      error: { thrownValue: unknown } | null;
      previousPathname: string;
      previousResetKey?: string | null;
    },
  ): {
    error: { thrownValue: unknown } | null;
    previousPathname: string;
    previousResetKey?: string | null;
  } | null;
};

function isErrorBoundaryInnerConstructor(value: unknown): value is ErrorBoundaryInnerConstructor {
  return value !== null && typeof value === "function";
}

function createErrorWithDigest(message: string, digest: string) {
  return Object.assign(new Error(message), { digest });
}

// Test the digest detection patterns used by the boundaries
describe("ErrorBoundary digest patterns", () => {
  it("NEXT_NOT_FOUND digest matches legacy not-found pattern", () => {
    const error = createErrorWithDigest("Not Found", "NEXT_NOT_FOUND");
    expect(Reflect.get(error, "digest")).toBe("NEXT_NOT_FOUND");
  });

  it("NEXT_HTTP_ERROR_FALLBACK;404 matches new not-found pattern", () => {
    const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
    const error = createErrorWithDigest("Not Found", digest);

    expect(Reflect.get(error, "digest")).toBe(digest);
    expect(digest.startsWith("NEXT_HTTP_ERROR_FALLBACK;")).toBe(true);
    expect(digest).toBe("NEXT_HTTP_ERROR_FALLBACK;404");
  });

  it("NEXT_HTTP_ERROR_FALLBACK;403 matches forbidden pattern", () => {
    const digest = "NEXT_HTTP_ERROR_FALLBACK;403";
    const error = createErrorWithDigest("Forbidden", digest);

    expect(Reflect.get(error, "digest")).toBe(digest);
    expect(digest.startsWith("NEXT_HTTP_ERROR_FALLBACK;")).toBe(true);
  });

  it("NEXT_HTTP_ERROR_FALLBACK;401 matches unauthorized pattern", () => {
    const digest = "NEXT_HTTP_ERROR_FALLBACK;401";
    const error = createErrorWithDigest("Unauthorized", digest);

    expect(Reflect.get(error, "digest")).toBe(digest);
    expect(digest.startsWith("NEXT_HTTP_ERROR_FALLBACK;")).toBe(true);
  });

  it("NEXT_REDIRECT digest matches redirect pattern", () => {
    const digest = "NEXT_REDIRECT;replace;/login;307;";
    const error = createErrorWithDigest("Redirect", digest);

    expect(Reflect.get(error, "digest")).toBe(digest);
    expect(digest.startsWith("NEXT_REDIRECT;")).toBe(true);
  });

  it("regular errors (no digest) are caught by ErrorBoundary", () => {
    const error = new Error("Something broke");
    // No digest property — this is a normal error
    expect("digest" in error).toBe(false);
  });

  it("errors with non-special digests are caught by ErrorBoundary", () => {
    const digest = "SOME_CUSTOM_DIGEST";
    const error = createErrorWithDigest("Custom error", digest);

    expect(Reflect.get(error, "digest")).toBe(digest);
    // These should NOT be re-thrown — they should be caught
    expect(digest).not.toBe("NEXT_NOT_FOUND");
    expect(digest.startsWith("NEXT_HTTP_ERROR_FALLBACK;")).toBe(false);
    expect(digest.startsWith("NEXT_REDIRECT;")).toBe(false);
  });
});

// Test the actual ErrorBoundary.getDerivedStateFromError classification.
// The real method THROWS for digest errors (re-throwing them past the boundary)
// and wraps regular thrown values so falsy values remain distinguishable from no error.
describe("ErrorBoundary digest classification (actual class)", () => {
  let ErrorBoundaryInnerClass: ErrorBoundaryInnerConstructor | null = null;
  let ErrorBoundaryInner: ErrorBoundaryInnerConstructor | null = null;

  beforeAll(async () => {
    const mod = await import("../packages/vinext/src/shims/error-boundary.js");
    const maybeInner = Reflect.get(mod, "ErrorBoundaryInner");
    if (isErrorBoundaryInnerConstructor(maybeInner)) {
      ErrorBoundaryInnerClass = maybeInner;
      ErrorBoundaryInner = maybeInner;
    }
  });

  it("rethrows NEXT_NOT_FOUND", () => {
    const e = createErrorWithDigest("NEXT_NOT_FOUND", "NEXT_NOT_FOUND");
    expect(ErrorBoundaryInnerClass).not.toBeNull();
    expect(() => ErrorBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("rethrows NEXT_HTTP_ERROR_FALLBACK;404", () => {
    const e = createErrorWithDigest("NEXT_HTTP_ERROR_FALLBACK;404", "NEXT_HTTP_ERROR_FALLBACK;404");
    expect(ErrorBoundaryInnerClass).not.toBeNull();
    expect(() => ErrorBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("rethrows NEXT_HTTP_ERROR_FALLBACK;403", () => {
    const e = createErrorWithDigest("NEXT_HTTP_ERROR_FALLBACK;403", "NEXT_HTTP_ERROR_FALLBACK;403");
    expect(ErrorBoundaryInnerClass).not.toBeNull();
    expect(() => ErrorBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("rethrows NEXT_HTTP_ERROR_FALLBACK;401", () => {
    const e = createErrorWithDigest("NEXT_HTTP_ERROR_FALLBACK;401", "NEXT_HTTP_ERROR_FALLBACK;401");
    expect(ErrorBoundaryInnerClass).not.toBeNull();
    expect(() => ErrorBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("rethrows NEXT_REDIRECT", () => {
    const e = createErrorWithDigest(
      "NEXT_REDIRECT;replace;/login;307;",
      "NEXT_REDIRECT;replace;/login;307;",
    );
    expect(ErrorBoundaryInnerClass).not.toBeNull();
    expect(() => ErrorBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("catches regular errors (no digest)", () => {
    const e = new Error("oops");
    expect(ErrorBoundaryInnerClass).not.toBeNull();
    const state = ErrorBoundaryInnerClass?.getDerivedStateFromError(e);
    expect(state).toEqual({ error: { thrownValue: e } });
  });

  it("catches errors with unknown digest", () => {
    const e = createErrorWithDigest("CUSTOM_ERROR", "CUSTOM_ERROR");
    expect(ErrorBoundaryInnerClass).not.toBeNull();
    const state = ErrorBoundaryInnerClass?.getDerivedStateFromError(e);
    expect(state).toEqual({ error: { thrownValue: e } });
  });

  it("catches errors with empty digest", () => {
    const e = createErrorWithDigest("Empty digest", "");
    expect(ErrorBoundaryInnerClass).not.toBeNull();
    const state = ErrorBoundaryInnerClass?.getDerivedStateFromError(e);
    expect(state).toEqual({ error: { thrownValue: e } });
  });

  it("catches falsy thrown values instead of treating them as empty state", () => {
    // Ported from Next.js: test/e2e/app-dir/errors/index.test.ts
    // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/errors/index.test.ts
    expect(ErrorBoundaryInnerClass).not.toBeNull();

    const falsyThrownValues = [undefined, null, 0, "", false];
    for (const thrownValue of falsyThrownValues) {
      const state = ErrorBoundaryInnerClass?.getDerivedStateFromError(thrownValue);
      expect(state).toEqual({ error: { thrownValue } });
    }
  });

  it("resets caught errors when the pathname changes", () => {
    expect(ErrorBoundaryInner).not.toBeNull();
    if (!ErrorBoundaryInner) {
      throw new Error("Expected ErrorBoundaryInner export");
    }

    function Fallback() {
      return null;
    }

    const state = ErrorBoundaryInner.getDerivedStateFromProps(
      {
        children: null,
        fallback: Fallback,
        pathname: "/next",
      },
      {
        error: { thrownValue: new Error("stuck") },
        previousPathname: "/previous",
        previousResetKey: null,
      },
    );

    expect(state).toEqual({
      error: null,
      previousPathname: "/next",
      previousResetKey: null,
    });
  });

  it("resets caught errors when the semantic reset key changes on the same pathname", () => {
    expect(ErrorBoundaryInner).not.toBeNull();
    if (!ErrorBoundaryInner) {
      throw new Error("Expected ErrorBoundaryInner export");
    }

    function Fallback() {
      return null;
    }

    const state = ErrorBoundaryInner.getDerivedStateFromProps(
      {
        children: null,
        fallback: Fallback,
        pathname: "/products/[id]",
        resetKey: "product-b",
      },
      {
        error: { thrownValue: new Error("stuck") },
        previousPathname: "/products/[id]",
        previousResetKey: "product-a",
      },
    );

    expect(state).toEqual({
      error: null,
      previousPathname: "/products/[id]",
      previousResetKey: "product-b",
    });
  });

  it("treats an empty semantic reset key as absent for pathname fallback", () => {
    expect(ErrorBoundaryInner).not.toBeNull();
    if (!ErrorBoundaryInner) {
      throw new Error("Expected ErrorBoundaryInner export");
    }

    function Fallback() {
      return null;
    }

    const state = ErrorBoundaryInner.getDerivedStateFromProps(
      {
        children: null,
        fallback: Fallback,
        pathname: "/next",
        resetKey: "",
      },
      {
        error: { thrownValue: new Error("stuck") },
        previousPathname: "/previous",
        previousResetKey: "",
      },
    );

    expect(state).toEqual({
      error: null,
      previousPathname: "/next",
      previousResetKey: null,
    });
  });

  it("resets caught errors when the pathname changes under an unchanged reset key", () => {
    expect(ErrorBoundaryInner).not.toBeNull();
    if (!ErrorBoundaryInner) {
      throw new Error("Expected ErrorBoundaryInner export");
    }

    const error = new Error("stuck");

    function Fallback() {
      return null;
    }

    const state = ErrorBoundaryInner.getDerivedStateFromProps(
      {
        children: null,
        fallback: Fallback,
        pathname: "/products/next",
        resetKey: "product-a",
      },
      {
        error: { thrownValue: error },
        previousPathname: "/products/previous",
        previousResetKey: "product-a",
      },
    );

    expect(state).toEqual({
      error: null,
      previousPathname: "/products/next",
      previousResetKey: "product-a",
    });
  });

  it("does not immediately clear a caught error on the same pathname", () => {
    expect(ErrorBoundaryInner).not.toBeNull();
    if (!ErrorBoundaryInner) {
      throw new Error("Expected ErrorBoundaryInner export");
    }

    const error = new Error("stuck");
    const baseState = {
      error: null,
      previousPathname: "/error-test",
      previousResetKey: null,
    };
    const stateAfterError = {
      ...baseState,
      ...ErrorBoundaryInner.getDerivedStateFromError(error),
    };

    function Fallback() {
      return null;
    }

    const stateAfterProps = ErrorBoundaryInner.getDerivedStateFromProps(
      {
        children: null,
        fallback: Fallback,
        pathname: "/error-test",
      },
      stateAfterError,
    );

    expect(stateAfterProps).toEqual({
      error: { thrownValue: error },
      previousPathname: "/error-test",
      previousResetKey: null,
    });
  });
});

describe("RedirectBoundary digest classification", () => {
  let RedirectErrorBoundaryClass: {
    getDerivedStateFromError(error: unknown): {
      redirect: string | null;
      redirectType: "push" | "replace" | null;
      handledRedirect: boolean;
    };
  } | null = null;

  beforeAll(async () => {
    const mod = await import("../packages/vinext/src/shims/error-boundary.js");
    RedirectErrorBoundaryClass = Reflect.get(mod, "RedirectErrorBoundary") ?? null;
  });

  it("catches Vinext redirect digests and decodes the target", () => {
    const e = Object.assign(new Error("NEXT_REDIRECT:/?auth=required"), {
      digest: "NEXT_REDIRECT;;%2F%3Fauth%3Drequired",
    });

    expect(RedirectErrorBoundaryClass).not.toBeNull();
    expect(RedirectErrorBoundaryClass?.getDerivedStateFromError(e)).toEqual({
      redirect: "/?auth=required",
      redirectType: "replace",
      handledRedirect: false,
    });
  });

  it("catches Next-style redirect digests and preserves push type", () => {
    const e = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;push;/login;307;",
    });

    expect(RedirectErrorBoundaryClass).not.toBeNull();
    expect(RedirectErrorBoundaryClass?.getDerivedStateFromError(e)).toEqual({
      redirect: "/login",
      redirectType: "push",
      handledRedirect: false,
    });
  });

  it("preserves semicolons inside redirect digest URLs", () => {
    const e = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;replace;javascript:window.location.assign('/boom');;307;",
    });

    expect(RedirectErrorBoundaryClass).not.toBeNull();
    expect(RedirectErrorBoundaryClass?.getDerivedStateFromError(e)).toEqual({
      redirect: "javascript:window.location.assign('/boom');",
      redirectType: "replace",
      handledRedirect: false,
    });
  });

  it("preserves percent escapes in Next-style raw redirect URLs", () => {
    const e = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;replace;/docs%2Fguide%3Bpart;307;",
    });

    expect(RedirectErrorBoundaryClass).not.toBeNull();
    expect(RedirectErrorBoundaryClass?.getDerivedStateFromError(e)).toEqual({
      redirect: "/docs%2Fguide%3Bpart",
      redirectType: "replace",
      handledRedirect: false,
    });
  });

  it("catches Next-style redirect digests with an empty URL", () => {
    const e = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;replace;;307;",
    });

    expect(RedirectErrorBoundaryClass).not.toBeNull();
    expect(RedirectErrorBoundaryClass?.getDerivedStateFromError(e)).toEqual({
      redirect: "",
      redirectType: "replace",
      handledRedirect: false,
    });
  });

  it("re-throws non-redirect errors", () => {
    const e = Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_NOT_FOUND" });

    expect(RedirectErrorBoundaryClass).not.toBeNull();
    expect(() => RedirectErrorBoundaryClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("re-throws incomplete redirect digests", () => {
    const e = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;push",
    });

    expect(RedirectErrorBoundaryClass).not.toBeNull();
    expect(() => RedirectErrorBoundaryClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("re-throws Next-style redirect errors with a malformed status", () => {
    const e = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;replace;/login;invalid;",
    });

    expect(RedirectErrorBoundaryClass).not.toBeNull();
    expect(() => RedirectErrorBoundaryClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  // A Server Action's redirect, which the router already navigated to: the
  // boundary only clears it, by remounting its segment once it is shown.
  it("marks handled redirect errors without navigating again", () => {
    const e = Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;;%2Flogin",
      handled: true,
    });

    expect(RedirectErrorBoundaryClass).not.toBeNull();
    expect(RedirectErrorBoundaryClass?.getDerivedStateFromError(e)).toEqual({
      redirect: null,
      redirectType: null,
      handledRedirect: true,
    });
  });
});

describe("isRedirectToCurrentUrl", () => {
  // A page whose redirect() targets its own URL would refetch forever, so the
  // page and slot boundaries don't follow it.
  it("matches only a redirect to the URL the browser is at", async () => {
    const { isRedirectToCurrentUrl } =
      await import("../packages/vinext/src/shims/error-boundary-navigation.js");
    vi.stubGlobal("window", { location: { href: "https://example.test/self?x=1" } });
    try {
      expect(isRedirectToCurrentUrl("/self?x=1")).toBe(true);
      expect(isRedirectToCurrentUrl("https://example.test/self?x=1")).toBe(true);
      expect(isRedirectToCurrentUrl("?x=1")).toBe(true);
      expect(isRedirectToCurrentUrl("/self")).toBe(false);
      expect(isRedirectToCurrentUrl("/self?x=1#top")).toBe(false);
      expect(isRedirectToCurrentUrl("https://other.test/self?x=1")).toBe(false);
      expect(isRedirectToCurrentUrl("javascript:alert(1)")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // Only the exact URL, hash included, refetches the page; a hash change scrolls.
  it("compares the hash exactly", async () => {
    const { isRedirectToCurrentUrl } =
      await import("../packages/vinext/src/shims/error-boundary-navigation.js");
    vi.stubGlobal("window", { location: { href: "https://example.test/self#section" } });
    try {
      expect(isRedirectToCurrentUrl("/self#section")).toBe(true);
      expect(isRedirectToCurrentUrl("https://example.test/self#section")).toBe(true);
      expect(isRedirectToCurrentUrl("/self")).toBe(false);
      expect(isRedirectToCurrentUrl("/self#other")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("RedirectBoundary reset", () => {
  type RedirectState = {
    redirect: string | null;
    redirectType: "push" | "replace" | null;
    handledRedirect: boolean;
    previousResetKey: string | null;
  };
  let getDerivedStateFromProps:
    | ((
        props: { isActive?: boolean; resetKey?: string | null },
        state: RedirectState,
      ) => Partial<RedirectState> | null)
    | null = null;

  beforeAll(async () => {
    const mod = await import("../packages/vinext/src/shims/error-boundary.js");
    getDerivedStateFromProps = (props, state) =>
      mod.RedirectErrorBoundary.getDerivedStateFromProps(props, state);
  });

  // A javascript: redirect is refused by the router, so HandleRedirect never
  // resets the boundary; navigating to another route must clear it.
  it("drops a pending redirect when the route reset key changes", () => {
    const state: RedirectState = {
      redirect: "javascript:alert(1)",
      redirectType: "replace",
      handledRedirect: false,
      previousResetKey: "/redirecting",
    };

    expect(getDerivedStateFromProps?.({ resetKey: "/redirecting" }, state)).toBeNull();
    expect(getDerivedStateFromProps?.({ resetKey: "/trigger" }, state)).toEqual({
      redirect: null,
      redirectType: null,
      handledRedirect: false,
      previousResetKey: "/trigger",
    });
  });

  // Regression: cloudflare/vinext#5044, ported from Next.js #100933
  // (packages/next/src/client/components/redirect-boundary.tsx). A handled
  // action redirect caught in a hidden segment waits for the segment to be
  // shown before it remounts, so the remount renders current data.
  it("keeps a handled redirect while its segment is hidden and clears it once shown", () => {
    const state: RedirectState = {
      redirect: null,
      redirectType: null,
      handledRedirect: true,
      previousResetKey: "/edit",
    };

    expect(getDerivedStateFromProps?.({ isActive: false, resetKey: "/edit" }, state)).toBeNull();
    expect(getDerivedStateFromProps?.({ isActive: true, resetKey: "/edit" }, state)).toEqual({
      handledRedirect: false,
    });
    // Outside any retained entry the segment is shown.
    expect(getDerivedStateFromProps?.({ resetKey: "/edit" }, state)).toEqual({
      handledRedirect: false,
    });
  });
});

// Test the actual ForbiddenBoundary.getDerivedStateFromError classification.
// Catches NEXT_HTTP_ERROR_FALLBACK;403 and re-throws everything else.
describe("ForbiddenBoundary digest classification", () => {
  let ForbiddenBoundaryInnerClass: {
    getDerivedStateFromError(error: unknown): Partial<{ forbidden: boolean }>;
  } | null = null;

  beforeAll(async () => {
    const mod = await import("../packages/vinext/src/shims/error-boundary.js");
    ForbiddenBoundaryInnerClass = Reflect.get(mod, "ForbiddenBoundaryInner") ?? null;
  });

  it("catches NEXT_HTTP_ERROR_FALLBACK;403", () => {
    const e = createErrorWithDigest("NEXT_HTTP_ERROR_FALLBACK;403", "NEXT_HTTP_ERROR_FALLBACK;403");
    expect(ForbiddenBoundaryInnerClass).not.toBeNull();
    const state = ForbiddenBoundaryInnerClass?.getDerivedStateFromError(e);
    expect(state).toMatchObject({ forbidden: true });
  });

  it("re-throws NEXT_HTTP_ERROR_FALLBACK;404 (notFound domain)", () => {
    const e = createErrorWithDigest("NEXT_HTTP_ERROR_FALLBACK;404", "NEXT_HTTP_ERROR_FALLBACK;404");
    expect(ForbiddenBoundaryInnerClass).not.toBeNull();
    expect(() => ForbiddenBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("re-throws NEXT_HTTP_ERROR_FALLBACK;401 (unauthorized domain)", () => {
    const e = createErrorWithDigest("NEXT_HTTP_ERROR_FALLBACK;401", "NEXT_HTTP_ERROR_FALLBACK;401");
    expect(ForbiddenBoundaryInnerClass).not.toBeNull();
    expect(() => ForbiddenBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("re-throws NEXT_HTTP_ERROR_FALLBACK;4030 (defensive: exact match, startsWith would be wrong)", () => {
    const e = createErrorWithDigest(
      "NEXT_HTTP_ERROR_FALLBACK;4030",
      "NEXT_HTTP_ERROR_FALLBACK;4030",
    );
    expect(ForbiddenBoundaryInnerClass).not.toBeNull();
    expect(() => ForbiddenBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("re-throws regular errors (no digest)", () => {
    const e = new Error("oops");
    expect(ForbiddenBoundaryInnerClass).not.toBeNull();
    expect(() => ForbiddenBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });
});

// Test the actual UnauthorizedBoundary.getDerivedStateFromError classification.
// Catches NEXT_HTTP_ERROR_FALLBACK;401 and re-throws everything else.
describe("UnauthorizedBoundary digest classification", () => {
  let UnauthorizedBoundaryInnerClass: {
    getDerivedStateFromError(error: unknown): Partial<{ unauthorized: boolean }>;
  } | null = null;

  beforeAll(async () => {
    const mod = await import("../packages/vinext/src/shims/error-boundary.js");
    UnauthorizedBoundaryInnerClass = Reflect.get(mod, "UnauthorizedBoundaryInner") ?? null;
  });

  it("catches NEXT_HTTP_ERROR_FALLBACK;401", () => {
    const e = createErrorWithDigest("NEXT_HTTP_ERROR_FALLBACK;401", "NEXT_HTTP_ERROR_FALLBACK;401");
    expect(UnauthorizedBoundaryInnerClass).not.toBeNull();
    const state = UnauthorizedBoundaryInnerClass?.getDerivedStateFromError(e);
    expect(state).toMatchObject({ unauthorized: true });
  });

  it("re-throws NEXT_HTTP_ERROR_FALLBACK;404 (notFound domain)", () => {
    const e = createErrorWithDigest("NEXT_HTTP_ERROR_FALLBACK;404", "NEXT_HTTP_ERROR_FALLBACK;404");
    expect(UnauthorizedBoundaryInnerClass).not.toBeNull();
    expect(() => UnauthorizedBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("re-throws NEXT_HTTP_ERROR_FALLBACK;403 (forbidden domain)", () => {
    const e = createErrorWithDigest("NEXT_HTTP_ERROR_FALLBACK;403", "NEXT_HTTP_ERROR_FALLBACK;403");
    expect(UnauthorizedBoundaryInnerClass).not.toBeNull();
    expect(() => UnauthorizedBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("re-throws NEXT_HTTP_ERROR_FALLBACK;4010 (defensive: exact match, startsWith would be wrong)", () => {
    const e = createErrorWithDigest(
      "NEXT_HTTP_ERROR_FALLBACK;4010",
      "NEXT_HTTP_ERROR_FALLBACK;4010",
    );
    expect(UnauthorizedBoundaryInnerClass).not.toBeNull();
    expect(() => UnauthorizedBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });

  it("re-throws regular errors (no digest)", () => {
    const e = new Error("oops");
    expect(UnauthorizedBoundaryInnerClass).not.toBeNull();
    expect(() => UnauthorizedBoundaryInnerClass?.getDerivedStateFromError(e)).toThrow(e);
  });
});

// Next.js's HTTPAccessFallbackErrorBoundary clears on any visible pathname
// change, and its LayoutRouter remounts it when the segment below it changes.
// https://github.com/vercel/next.js/blob/canary/packages/next/src/client/components/http-access-fallback/error-boundary.tsx
describe("HTTP access boundary reset", () => {
  type AccessBoundaryInner = {
    getDerivedStateFromProps(
      props: { children: null; fallback: null; pathname: string; resetKey?: string | null },
      state: Record<string, unknown>,
    ): Record<string, unknown> | null;
  };
  const boundaries: [string, string][] = [
    ["NotFoundBoundaryInner", "notFound"],
    ["ForbiddenBoundaryInner", "forbidden"],
    ["UnauthorizedBoundaryInner", "unauthorized"],
  ];
  let mod: Record<string, unknown>;

  beforeAll(async () => {
    mod = await import("../packages/vinext/src/shims/error-boundary.js");
  });

  function readBoundary(name: string): AccessBoundaryInner {
    const boundary = Reflect.get(mod, name) as AccessBoundaryInner | undefined;
    if (!boundary) throw new Error(`Expected ${name} export`);
    return boundary;
  }

  it("clears on a pathname change when the reset key stays the same", () => {
    // An intercepted navigation keeps the source route's reset key while the
    // visible pathname moves from /feed/photo/999 to /feed/photo/1.
    for (const [name, flag] of boundaries) {
      const state = readBoundary(name).getDerivedStateFromProps(
        { children: null, fallback: null, pathname: "/feed/photo/1", resetKey: '["feed"]' },
        { [flag]: true, previousPathname: "/feed/photo/999", previousResetKey: '["feed"]' },
      );
      expect(state).toEqual({
        [flag]: false,
        previousPathname: "/feed/photo/1",
        previousResetKey: '["feed"]',
      });
    }
  });

  it("clears on a reset key change when the pathname stays the same", () => {
    // A search-only change that rewrites to a sibling page changes the segment
    // below the boundary, which Next.js remounts.
    for (const [name, flag] of boundaries) {
      const state = readBoundary(name).getDerivedStateFromProps(
        { children: null, fallback: null, pathname: "/alias", resetKey: '["docs","present"]' },
        { [flag]: true, previousPathname: "/alias", previousResetKey: '["docs","missing"]' },
      );
      expect(state).toEqual({
        [flag]: false,
        previousPathname: "/alias",
        previousResetKey: '["docs","present"]',
      });
    }
  });

  it("stays caught when neither the pathname nor the reset key changes", () => {
    for (const [name, flag] of boundaries) {
      const state = readBoundary(name).getDerivedStateFromProps(
        { children: null, fallback: null, pathname: "/alias", resetKey: '["docs"]' },
        { [flag]: true, previousPathname: "/alias", previousResetKey: '["docs"]' },
      );
      expect(state).toEqual({
        [flag]: true,
        previousPathname: "/alias",
        previousResetKey: '["docs"]',
      });
    }
  });
});

// Fizz has no error boundaries, so the document renders the parallel slot
// boundaries that catch a slot's notFound() caught, from the same payload.
describe("NotFoundBoundary caught in the document", () => {
  it("renders its fallback when its id is caught, and its children otherwise", async () => {
    const React = await import("react");
    const { renderToString } = await import("react-dom/server");
    const { NotFoundBoundary } = await import("../packages/vinext/src/shims/error-boundary.js");
    const { withCaughtNotFoundBoundaries } =
      await import("../packages/vinext/src/shims/caught-not-found-boundaries.js");
    const Boundary = NotFoundBoundary as React.ComponentType<{
      caughtId?: string;
      children?: React.ReactNode;
      fallback: React.ReactNode;
    }>;
    const boundary = (caughtId?: string) =>
      React.createElement(
        Boundary,
        { caughtId, fallback: React.createElement("p", null, "slot not found") },
        React.createElement("p", null, "slot page"),
      );
    const caught = {
      ids: new Set(["slot:team:/:0", "slot:team:/:1"]),
      rendered: new Set<string>(),
    };
    const render = (element: React.ReactElement) =>
      renderToString(withCaughtNotFoundBoundaries(caught, element));

    expect(render(boundary("slot:team:/:0"))).toContain("slot not found");
    expect(render(boundary("slot:team:/:0"))).not.toContain("slot page");
    expect(render(boundary("slot:team:/:2"))).toContain("slot page");
    expect(render(boundary())).toContain("slot page");
    expect(renderToString(boundary("slot:team:/:0"))).toContain("slot page");
    expect([...caught.rendered]).toEqual(["slot:team:/:0"]);

    // A caught boundary inside another never renders, so its id isn't sent.
    caught.rendered.clear();
    const outer = React.createElement(
      Boundary,
      { caughtId: "slot:team:/:0", fallback: React.createElement("p", null, "outer not found") },
      boundary("slot:team:/:1"),
    );
    expect(render(outer)).toContain("outer not found");
    expect([...caught.rendered]).toEqual(["slot:team:/:0"]);
  });

  it("renders the page's forbidden or unauthorized boundary caught by its id", async () => {
    const React = await import("react");
    const { renderToString } = await import("react-dom/server");
    const { ForbiddenBoundary, UnauthorizedBoundary } =
      await import("../packages/vinext/src/shims/error-boundary.js");
    const { withCaughtNotFoundBoundaries } =
      await import("../packages/vinext/src/shims/caught-not-found-boundaries.js");
    const caught = { ids: new Set(["page:403", "page:401"]), rendered: new Set<string>() };
    type BoundaryComponent = React.ComponentType<{
      caughtId?: string;
      children?: React.ReactNode;
      fallback: React.ReactNode;
    }>;
    const render = (boundary: unknown, caughtId?: string) =>
      renderToString(
        withCaughtNotFoundBoundaries(
          caught,
          React.createElement(
            boundary as BoundaryComponent,
            { caughtId, fallback: React.createElement("p", null, "caught") },
            React.createElement("p", null, "children"),
          ),
        ),
      );

    expect(render(ForbiddenBoundary, "page:403")).toContain("caught");
    expect(render(UnauthorizedBoundary, "page:401")).toContain("caught");
    expect(render(ForbiddenBoundary, "page")).toContain("children");
    expect(render(UnauthorizedBoundary)).toContain("children");
    expect([...caught.rendered]).toEqual(["page:403", "page:401"]);
  });
});

describe("the page entry the document renders", () => {
  it("counts the shell error's copies only the page's subtree renders", async () => {
    // Next.js wraps the whole children subtree in the page's boundary, so a
    // Server Component the page renders throws to it as the page does. The
    // RSC render can't tell that copy from a layout's child's or a slot's,
    // so the document counts the copies only the page's entry renders, and
    // the page's boundary catches only when every copy is one of them.
    const React = await import("react");
    const { renderToReadableStream } = await import("react-dom/server.edge");
    const { loadCacheFlightCodec } = await import("./helpers/cache-flight-codec.js");
    const { ElementsContext, Slot } = await import("../packages/vinext/src/shims/slot.js");
    const { countPageEntryRejections, withRenderedPageEntry } =
      await import("../packages/vinext/src/shims/caught-not-found-boundaries.js");
    const { resolveAppPageCaughtAccessBoundaries } =
      await import("../packages/vinext/src/server/app-page-execution.js");
    const codec = loadCacheFlightCodec();
    const h = React.createElement;
    const signal = (status: number) => {
      const digest = `NEXT_HTTP_ERROR_FALLBACK;${status}`;
      throw Object.assign(new Error(digest), { digest });
    };
    const Thrower = ({ status }: { status: number }) => signal(status);
    const AsyncThrower = async ({ status }: { status: number }) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return signal(status);
    };
    const content = (id: string, child: React.ReactNode) =>
      h("section", { id }, h("p", null, id), child);

    const renderDocument = async (
      status: number,
      record: { page: React.ReactNode; layout: React.ReactNode; sidebar: React.ReactNode },
    ) => {
      const copies: unknown[] = [];
      const elements = (await codec.createFromReadableStream(
        codec.renderToReadableStream(record, {
          onError: (error: unknown) => {
            copies.push(error);
            return (error as { digest?: string }).digest;
          },
        }),
      )) as Record<string, unknown>;
      const pageEntry: { id?: string; elements?: Record<string, unknown> } = {};
      const document = withRenderedPageEntry(
        pageEntry,
        h(
          ElementsContext.Provider,
          { value: elements as never },
          h(Slot, { id: "page", page: true }),
          h(Slot, { id: "layout" }),
          h(Slot, { id: "sidebar" }),
        ),
      );
      const shellError = await renderToReadableStream(document, { onError() {} }).then(
        () => null,
        (error: unknown) => error,
      );
      expect(shellError).toMatchObject({ digest: `NEXT_HTTP_ERROR_FALLBACK;${status}` });
      expect(pageEntry).toEqual({ id: "page", elements });
      const count = countPageEntryRejections(pageEntry, shellError);
      return {
        count,
        copies: copies.length,
        caught: resolveAppPageCaughtAccessBoundaries(shellError, copies, {
          catchesRouteSignals: true,
          countPageRejections: () => count,
        }),
      };
    };
    const renderThrower = (thrower: "page" | "page-async" | "layout" | "sidebar") => {
      const status = { page: 404, "page-async": 403, layout: 401, sidebar: 404 }[thrower];
      const child = (at: string) =>
        thrower === at
          ? h(Thrower, { status })
          : thrower === `${at}-async`
            ? h(AsyncThrower, { status })
            : null;
      const Page = async () => content("page", child("page"));
      return renderDocument(status, {
        page: h(Page),
        layout: content("layout", child("layout")),
        sidebar: content("sidebar", child("sidebar")),
      });
    };

    expect(await renderThrower("page")).toEqual({ count: 1, copies: 1, caught: ["page"] });
    expect(await renderThrower("page-async")).toEqual({
      count: 1,
      copies: 1,
      caught: ["page:403"],
    });
    // A layout's child component and a sibling slot's subtree render
    // outside the page's entry.
    expect(await renderThrower("layout")).toEqual({ count: 0, copies: 1, caught: null });
    expect(await renderThrower("sidebar")).toEqual({ count: 0, copies: 1, caught: null });

    // A layout's child inside a Suspense boundary leaves the shell to the
    // page's copy, but it is a copy the page's entry doesn't render.
    const Page = () => content("page", h(Thrower, { status: 404 }));
    expect(
      await renderDocument(404, {
        page: h(Page),
        layout: content(
          "layout",
          h(React.Suspense, { fallback: null }, h(Thrower, { status: 404 })),
        ),
        sidebar: null,
      }),
    ).toEqual({ count: 1, copies: 2, caught: null });

    // Flight keeps a Set or a Map of children in the page's subtree.
    const SetPage = () => content("page", new Set([h(Thrower, { status: 404 })]));
    const MapPage = () => content("page", new Map([["child", h(AsyncThrower, { status: 403 })]]));
    expect(await renderDocument(404, { page: h(SetPage), layout: null, sidebar: null })).toEqual({
      count: 1,
      copies: 1,
      caught: ["page"],
    });
    expect(await renderDocument(403, { page: h(MapPage), layout: null, sidebar: null })).toEqual({
      count: 1,
      copies: 1,
      caught: ["page:403"],
    });

    // An element the layout and the page share renders one copy in both.
    const shared = h(Thrower, { status: 404 });
    const SharingPage = () => content("page", shared);
    const sharing = await renderDocument(404, {
      page: h(SharingPage),
      layout: content("layout", shared),
      sidebar: null,
    });
    expect(sharing).toEqual({ count: 0, copies: 1, caught: null });
  });

  it("counts nothing it can't read, and walks a deep or cyclic payload", async () => {
    const { countPageEntryRejections } =
      await import("../packages/vinext/src/shims/caught-not-found-boundaries.js");
    const digest = "NEXT_HTTP_ERROR_FALLBACK;404";
    const error = Object.assign(new Error(digest), { digest });
    // A settled chunk, as the Flight client marks a rejected one.
    const rejected = Object.assign(Promise.reject(error), { status: "rejected", reason: error });
    rejected.catch(() => {});
    let deep: unknown = rejected;
    for (let depth = 0; depth < 100_000; depth++) deep = [{ children: deep }];
    const cyclic: Record<string, unknown> = { rejected };
    cyclic.self = cyclic;
    const unreadable = new Proxy(
      {},
      {
        get() {
          throw new Error("unreadable");
        },
      },
    );

    expect(countPageEntryRejections({ id: "page", elements: { page: deep } }, error)).toBe(1);
    expect(countPageEntryRejections({ id: "page", elements: { page: cyclic } }, error)).toBe(1);
    expect(
      countPageEntryRejections({ id: "page", elements: { page: cyclic, layout: rejected } }, error),
    ).toBe(0);
    expect(
      countPageEntryRejections({ id: "page", elements: { page: [unreadable, rejected] } }, error),
    ).toBe(0);
    expect(countPageEntryRejections({}, error)).toBe(0);
  });

  it("records only the Slot that renders the route's page", async () => {
    const React = await import("react");
    const { renderToString } = await import("react-dom/server");
    const { ElementsContext, Slot } = await import("../packages/vinext/src/shims/slot.js");
    const { withRenderedPageEntry } =
      await import("../packages/vinext/src/shims/caught-not-found-boundaries.js");
    const h = React.createElement;
    const elements = { layout: h("p", null, "layout"), page: h("p", null, "page") };
    const pageEntry: { id?: string; elements?: Record<string, unknown> } = {};
    renderToString(
      withRenderedPageEntry(
        pageEntry,
        h(ElementsContext.Provider, { value: elements as never }, h(Slot, { id: "layout" })),
      ),
    );
    expect(pageEntry).toEqual({});
    renderToString(
      withRenderedPageEntry(
        pageEntry,
        h(
          ElementsContext.Provider,
          { value: elements as never },
          h(Slot, { id: "page", page: true }),
        ),
      ),
    );
    expect(pageEntry).toEqual({ id: "page", elements });
  });
});

describe("shown segment fallback tracking", () => {
  let isSegmentFallbackShown: () => boolean;

  beforeAll(async () => {
    ({ isSegmentFallbackShown } =
      await import("../packages/vinext/src/shims/internal/shown-segment-fallbacks.js"));
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, Symbol.for("vinext.shownSegmentFallbacks"));
  });

  it("reports each segment boundary while it renders its fallback", async () => {
    const {
      ErrorBoundaryInner,
      ForbiddenBoundaryInner,
      NotFoundBoundaryInner,
      UnauthorizedBoundaryInner,
    } = await import("../packages/vinext/src/shims/error-boundary.js");
    const props = { children: null, pathname: "/s/one" };
    const boundaries = [
      {
        instance: new ErrorBoundaryInner({ ...props, fallback: () => null }),
        shown: { error: { thrownValue: new Error("boom") } },
        hidden: { error: null },
      },
      {
        instance: new NotFoundBoundaryInner({ ...props, fallback: null }),
        shown: { notFound: true },
        hidden: { notFound: false },
      },
      {
        instance: new ForbiddenBoundaryInner({ ...props, fallback: null }),
        shown: { forbidden: true },
        hidden: { forbidden: false },
      },
      {
        instance: new UnauthorizedBoundaryInner({ ...props, fallback: null }),
        shown: { unauthorized: true },
        hidden: { unauthorized: false },
      },
    ];
    for (const { instance, shown, hidden } of boundaries) {
      const boundary = instance as unknown as {
        state: object;
        componentDidMount(): void;
        componentDidUpdate(): void;
        componentWillUnmount(): void;
      };
      boundary.componentDidMount();
      expect(isSegmentFallbackShown()).toBe(false);
      boundary.state = { ...boundary.state, ...shown };
      boundary.componentDidUpdate();
      expect(isSegmentFallbackShown()).toBe(true);
      boundary.state = { ...boundary.state, ...hidden };
      boundary.componentDidUpdate();
      expect(isSegmentFallbackShown()).toBe(false);
      boundary.state = { ...boundary.state, ...shown };
      boundary.componentDidUpdate();
      boundary.componentWillUnmount();
      expect(isSegmentFallbackShown()).toBe(false);
      // A boundary can also mount with its fallback already shown.
      boundary.componentDidMount();
      expect(isSegmentFallbackShown()).toBe(true);
      boundary.componentWillUnmount();
      expect(isSegmentFallbackShown()).toBe(false);
    }

    // Any one boundary still showing its fallback keeps the flag set.
    const [first, second] = boundaries.map(
      ({ instance }) => instance as unknown as { componentWillUnmount(): void },
    );
    for (const { instance, shown } of boundaries.slice(0, 2)) {
      const boundary = instance as unknown as { state: object; componentDidMount(): void };
      boundary.state = { ...boundary.state, ...shown };
      boundary.componentDidMount();
    }
    first.componentWillUnmount();
    expect(isSegmentFallbackShown()).toBe(true);
    second.componentWillUnmount();
    expect(isSegmentFallbackShown()).toBe(false);
  });

  it("reports a catchError boundary while it renders its fallback", async () => {
    const React = (await import("react")).default;
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { catchError } = await import("../packages/vinext/src/shims/error.js");
    const Boundary = catchError(() => null) as unknown as (props: object) => React.ReactElement;
    // The class component is internal, so read it off the element the wrapper
    // renders.
    let CatchErrorClass: unknown = null;
    function Capture(): null {
      CatchErrorClass = Boundary({}).type;
      return null;
    }
    renderToStaticMarkup(React.createElement(Capture));
    const boundary = new (CatchErrorClass as new (props: object) => {
      state: { error: { thrownValue: unknown } | null; previousPathname: string | null };
      componentDidMount(): void;
      componentDidUpdate(): void;
      componentWillUnmount(): void;
    })({
      children: null,
      fallback: () => null,
      isPagesRouter: false,
      pathname: "/s/one",
      props: {},
    });
    boundary.componentDidMount();
    expect(isSegmentFallbackShown()).toBe(false);

    boundary.state = { ...boundary.state, error: { thrownValue: new Error("boom") } };
    boundary.componentDidUpdate();
    expect(isSegmentFallbackShown()).toBe(true);
    boundary.state = { ...boundary.state, error: null };
    boundary.componentDidUpdate();
    expect(isSegmentFallbackShown()).toBe(false);
    // A child that throws on its first render mounts the fallback directly.
    boundary.state = { ...boundary.state, error: { thrownValue: new Error("boom") } };
    boundary.componentDidMount();
    expect(isSegmentFallbackShown()).toBe(true);
    boundary.componentWillUnmount();
    expect(isSegmentFallbackShown()).toBe(false);
  });
});
