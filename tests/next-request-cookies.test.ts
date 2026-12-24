import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { NextRequest } from "../packages/vinext/src/shims/server.js";
import * as cookieParser from "../packages/vinext/src/utils/parse-cookie.js";

// Next.js canary snapshots the header at construction and parses it on first read:
// https://github.com/vercel/next.js/commit/ed50fe2d638637c35f5e9b66c61a2b84bb6ac105
// Related upstream tests: test/unit/web-runtime/next-request.test.ts
// and test/e2e/middleware-general/test/index.test.ts.
describe("NextRequest lazy cookies", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses cookies only on first access and reuses the cookie object", () => {
    const parse = vi.spyOn(cookieParser, "parseEdgeRequestCookieHeader");
    const request = new NextRequest("https://example.com/about", {
      headers: { cookie: "session=hello%20world; theme=dark" },
    });

    expect(request.nextUrl.pathname).toBe("/about");
    expect(request.headers.get("cookie")).toBe("session=hello%20world; theme=dark");
    expect(parse).not.toHaveBeenCalled();

    const cookies = request.cookies;
    expect(cookies.getAll()).toEqual([
      { name: "session", value: "hello world" },
      { name: "theme", value: "dark" },
    ]);
    expect(request.cookies).toBe(cookies);
    expect(parse).toHaveBeenCalledExactlyOnceWith("session=hello%20world; theme=dark");
  });

  it.each(["set", "append", "delete"] as const)(
    "preserves the initial cookies when headers.%s runs before the first read",
    (operation) => {
      const request = new NextRequest("https://example.com", {
        headers: { cookie: "session=original" },
      });
      if (operation === "delete") request.headers.delete("cookie");
      else request.headers[operation]("cookie", "session=changed; added=1");
      const changedHeader = request.headers.get("cookie");

      expect(request.cookies.getAll()).toEqual([{ name: "session", value: "original" }]);
      expect(request.headers.get("cookie")).toBe(changedHeader);
      request.cookies.set("theme", "dark");
      expect(request.headers.get("cookie")).toBe("session=original; theme=dark");
    },
  );

  it("keeps an initially absent header empty until cookies are changed", () => {
    const request = new NextRequest("https://example.com");
    request.headers.set("cookie", "later=value");

    expect(request.cookies.size).toBe(0);
    expect(request.headers.get("cookie")).toBe("later=value");
    request.cookies.set("first", "hello world");
    expect(request.headers.get("cookie")).toBe("first=hello%20world");
  });

  it("keeps cookie mutations linked to the request headers", () => {
    const request = new NextRequest("https://example.com", {
      headers: { cookie: "session=original; theme=light" },
    });
    const cookies = request.cookies;
    request.headers.set("cookie", "session=changed");

    expect(cookies.get("session")).toEqual({ name: "session", value: "original" });
    cookies.set("theme", "dark");
    expect(request.headers.get("cookie")).toBe("session=original; theme=dark");
    expect(cookies.delete("session")).toBe(true);
    expect(request.headers.get("cookie")).toBe("theme=dark");
    expect(cookies.clear()).toBe(cookies);
    expect(request.headers.has("cookie")).toBe(false);
    expect(request.cookies).toBe(cookies);
  });

  it("preserves malformed, bare, encoded and duplicate cookie handling", () => {
    const request = new NextRequest("https://example.com", {
      headers: { cookie: "broken=%ZZ; flag; name=first; name=last; encoded=%E4%BD%A0%E5%A5%BD" },
    });
    request.headers.delete("cookie");

    expect(request.cookies.getAll()).toEqual([
      { name: "flag", value: "true" },
      { name: "name", value: "last" },
      { name: "encoded", value: "你好" },
    ]);
    expect(request.headers.has("cookie")).toBe(false);
  });
});
