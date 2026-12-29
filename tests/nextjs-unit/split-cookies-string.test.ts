/**
 * Ported from Next.js: test/unit/split-cookies-string.test.ts
 * https://github.com/vercel/next.js/blob/v16.6.0-canary.39/test/unit/split-cookies-string.test.ts
 *
 * Upstream calls `splitCookiesString` directly. vinext's splitter is private:
 * `ResponseCookies` uses it to read a joined `set-cookie` header on runtimes
 * whose `Headers` has no `getSetCookie()`. These cases take that path through
 * `NextResponse` cookies, with `getSetCookie` removed, and check that the
 * joined header gives the same cookies as the upstream expected split, each
 * appended as a `set-cookie` header of its own.
 */
import { createRequire } from "node:module";
import { describe, expect, it } from "vite-plus/test";
import { NextResponse } from "../../packages/vinext/src/shims/server.js";

type CookieSerializeOptions = {
  domain?: string;
  expires?: Date;
  httpOnly?: boolean;
  maxAge?: number;
  path?: string;
  sameSite?: "lax" | "strict" | "none";
  secure?: boolean;
};

const cookie: {
  serialize(name: string, value: string, options?: CookieSerializeOptions): string;
} = createRequire(import.meta.url)("next/dist/compiled/cookie");

function generateCookies(
  ...cookieOptions: (CookieSerializeOptions & { name: string; value: string })[]
) {
  const cookies = cookieOptions.map((opts) => cookie.serialize(opts.name, opts.value, opts));
  return {
    joined: cookies.join(", "),
    expected: cookies,
  };
}

const getSetCookie = Object.getOwnPropertyDescriptor(Headers.prototype, "getSetCookie");

/**
 * The cookies `NextResponse` reads from one joined `set-cookie` header, on a
 * runtime whose `Headers` has no `getSetCookie()`.
 */
function splitCookiesString(joined: string) {
  Object.defineProperty(Headers.prototype, "getSetCookie", {
    configurable: true,
    value: undefined,
  });
  try {
    return new NextResponse(null, { headers: { "set-cookie": joined } }).cookies.getAll();
  } finally {
    if (getSetCookie) Object.defineProperty(Headers.prototype, "getSetCookie", getSetCookie);
  }
}

/** The cookies `NextResponse` reads from one `set-cookie` header per cookie. */
function cookiesOf(expected: string[]) {
  const headers = new Headers();
  for (const setCookie of expected) headers.append("set-cookie", setCookie);
  return new NextResponse(null, { headers }).cookies.getAll();
}

describe("splitCookiesString", () => {
  describe("with a single cookie", () => {
    it("should parse a plain value", () => {
      const { joined, expected } = generateCookies({
        name: "foo",
        value: "bar",
      });
      const result = splitCookiesString(joined);
      expect(result).toEqual(cookiesOf(expected));
    });

    it("should parse expires", () => {
      const { joined, expected } = generateCookies({
        name: "foo",
        value: "bar",
        expires: new Date(),
      });
      const result = splitCookiesString(joined);
      expect(result).toEqual(cookiesOf(expected));
    });

    it("should parse max-age", () => {
      const { joined, expected } = generateCookies({
        name: "foo",
        value: "bar",
        maxAge: 10,
      });
      const result = splitCookiesString(joined);
      expect(result).toEqual(cookiesOf(expected));
    });

    it("should parse path", () => {
      const { joined, expected } = generateCookies({
        name: "foo",
        value: "bar",
        path: "/path",
      });
      const result = splitCookiesString(joined);
      expect(result).toEqual(cookiesOf(expected));
    });

    it("should parse with all the options", () => {
      const { joined, expected } = generateCookies({
        name: "foo",
        value: "bar",
        expires: new Date(Date.now() + 10 * 1000),
        maxAge: 10,
        domain: "https://foo.bar",
        httpOnly: true,
        path: "/path",
        sameSite: "lax",
        secure: true,
      });
      const result = splitCookiesString(joined);
      expect(result).toEqual(cookiesOf(expected));
    });
  });

  describe("with a multiple cookies", () => {
    it("should parse a plain value", () => {
      const { joined, expected } = generateCookies(
        {
          name: "foo",
          value: "bar",
        },
        {
          name: "x",
          value: "y",
        },
      );
      const result = splitCookiesString(joined);
      expect(result).toEqual(cookiesOf(expected));
    });

    it("should parse expires", () => {
      const { joined, expected } = generateCookies(
        {
          name: "foo",
          value: "bar",
          expires: new Date(),
        },
        {
          name: "x",
          value: "y",
          expires: new Date(),
        },
      );
      const result = splitCookiesString(joined);
      expect(result).toEqual(cookiesOf(expected));
    });

    it("should parse max-age", () => {
      const { joined, expected } = generateCookies(
        {
          name: "foo",
          value: "bar",
          maxAge: 10,
        },
        {
          name: "x",
          value: "y",
          maxAge: 10,
        },
      );
      const result = splitCookiesString(joined);
      expect(result).toEqual(cookiesOf(expected));
    });

    it("should parse path", () => {
      const { joined, expected } = generateCookies(
        {
          name: "foo",
          value: "bar",
          path: "/path",
        },
        {
          name: "x",
          value: "y",
          path: "/path",
        },
      );
      const result = splitCookiesString(joined);
      expect(result).toEqual(cookiesOf(expected));
    });

    it("should parse with all the options", () => {
      const { joined, expected } = generateCookies(
        {
          name: "foo",
          value: "bar",
          expires: new Date(Date.now() + 10 * 1000),
          maxAge: 10,
          domain: "https://foo.bar",
          httpOnly: true,
          path: "/path",
          sameSite: "lax",
          secure: true,
        },
        {
          name: "x",
          value: "y",
          expires: new Date(Date.now() + 20 * 1000),
          maxAge: 20,
          domain: "https://x.y",
          httpOnly: true,
          path: "/path",
          sameSite: "strict",
          secure: true,
        },
      );
      const result = splitCookiesString(joined);
      expect(result).toEqual(cookiesOf(expected));
    });
  });
});
