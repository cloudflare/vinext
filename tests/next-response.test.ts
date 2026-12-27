import { describe, expect, it } from "vite-plus/test";
import { NextResponse } from "../packages/vinext/src/shims/server.js";

describe("NextResponse", () => {
  // Next.js delegates JSON serialization to Response.json(), including its
  // top-level serialization failures:
  // https://github.com/vercel/next.js/blob/0a904678683422544595e6af17614f3f7be583bc/packages/next/src/server/web/spec-extension/response.ts#L143-L162
  it.each([
    { name: "undefined", value: undefined },
    { name: "a function", value: () => undefined },
    { name: "a symbol", value: Symbol("invalid-json") },
  ])("rejects $name as a JSON response body", ({ value }) => {
    expect(() => NextResponse.json(value)).toThrow(TypeError);
    expect(() => NextResponse.json(value, { status: 201 })).toThrow(TypeError);
  });

  // Ported from Next.js: test/unit/web-runtime/next-response.test.ts
  // https://github.com/vercel/next.js/blob/0a904678683422544595e6af17614f3f7be583bc/test/unit/web-runtime/next-response.test.ts
  it("preserves custom content-type and defaults to application/json in NextResponse.json", async () => {
    const plain = NextResponse.json({ hello: "world" });
    expect(plain.status).toBe(200);
    expect(plain.headers.get("content-type")).toBe("application/json");
    expect(await plain.json()).toEqual({ hello: "world" });

    const custom = NextResponse.json(
      { ok: true },
      { headers: { "content-type": "application/problem+json" } },
    );
    expect(custom.headers.get("content-type")).toBe("application/problem+json");
    expect(await custom.json()).toEqual({ ok: true });
  });

  // Ported from Next.js: test/unit/web-runtime/next-response.test.ts
  // https://github.com/vercel/next.js/blob/0a904678683422544595e6af17614f3f7be583bc/test/unit/web-runtime/next-response.test.ts
  it("preserves inherited status, statusText, and headers when a Response is passed as init to NextResponse.json", async () => {
    const upstream = new Response(null, {
      status: 422,
      statusText: "Unprocessable Entity",
      headers: { "x-upstream": "true" },
    });
    const response = NextResponse.json({ error: "invalid" }, upstream);

    expect(response.status).toBe(422);
    expect(response.statusText).toBe("Unprocessable Entity");
    expect(response.headers.get("x-upstream")).toBe("true");
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ error: "invalid" });
  });

  it("preserves inherited metadata and custom content-type when a NextResponse is passed as init to NextResponse.json", async () => {
    const upstream = new NextResponse(null, {
      status: 422,
      statusText: "Unprocessable Entity",
      headers: [
        ["x-upstream", "next"],
        ["content-type", "application/problem+json"],
        ["set-cookie", "session=abc; Path=/"],
      ],
    });
    const response = NextResponse.json({ error: "invalid" }, upstream);

    expect(response.status).toBe(422);
    expect(response.statusText).toBe("Unprocessable Entity");
    expect(response.headers.get("x-upstream")).toBe("next");
    expect(response.headers.get("content-type")).toBe("application/problem+json");
    expect(response.cookies.get("session")?.value).toBe("abc");
    expect(await response.json()).toEqual({ error: "invalid" });
  });

  // Ported from Next.js: test/unit/web-runtime/next-response.test.ts
  // https://github.com/vercel/next.js/blob/0a904678683422544595e6af17614f3f7be583bc/test/unit/web-runtime/next-response.test.ts
  it("converts only Fetch init fields once, before serializing the body", () => {
    const order: string[] = [];
    let statusReads = 0;
    let statusTextReads = 0;
    let headersReads = 0;
    const init = {
      get status() {
        order.push("status");
        return ++statusReads === 1 ? 422 : 200;
      },
      get statusText() {
        order.push("statusText");
        return ++statusTextReads === 1 ? "Unprocessable Entity" : "OK";
      },
      get headers() {
        order.push("headers");
        return ++headersReads === 1 ? { "x-once": "first" } : { "x-once": "second" };
      },
      get unrelated() {
        throw new Error("not a ResponseInit member");
      },
      url: "/relative",
    };
    const response = NextResponse.json(
      {
        toJSON() {
          order.push("toJSON");
          return { ok: true };
        },
      },
      init,
    );
    expect(response.status).toBe(422);
    expect(response.statusText).toBe("Unprocessable Entity");
    expect(response.headers.get("x-once")).toBe("first");
    expect(statusReads).toBe(1);
    expect(statusTextReads).toBe(1);
    expect(headersReads).toBe(1);
    expect(order.at(-1)).toBe("toJSON");
    expect(order.slice(0, 3).sort()).toEqual(["headers", "status", "statusText"]);

    const mutable = { status: 409, statusText: "Conflict", headers: { "x-test": "before" } };
    const result = NextResponse.json(
      {
        toJSON() {
          mutable.status = 200;
          mutable.statusText = "OK";
          mutable.headers["x-test"] = "after";
          return {};
        },
      },
      mutable,
    );
    expect(result.status).toBe(409);
    expect(result.statusText).toBe("Conflict");
    expect(result.headers.get("x-test")).toBe("before");
  });

  // Ported from Next.js: test/unit/web-runtime/next-response-cookies.test.ts
  // https://github.com/vercel/next.js/blob/0a904678683422544595e6af17614f3f7be583bc/test/unit/web-runtime/next-response-cookies.test.ts
  it("keeps the original cookie snapshot while writing through to the response", () => {
    const response = new NextResponse(null, {
      headers: [
        ["set-cookie", "a=1"],
        ["set-cookie", "b=2"],
      ],
    });
    response.headers.delete("set-cookie");
    expect(response.cookies.get("a")?.value).toBe("1");
    expect(response.cookies.get("b")?.value).toBe("2");

    const empty = new NextResponse();
    empty.headers.append("set-cookie", "coupon=50%25; Path=/");
    expect(empty.cookies.has("coupon")).toBe(false);
    expect(empty.headers.get("set-cookie")).toBe("coupon=50%25; Path=/");
    empty.cookies.set("theme", "dark");
    expect(empty.headers.get("set-cookie")).toBe("theme=dark; Path=/");
    expect(empty.headers.get("x-middleware-set-cookie")).toBe("theme=dark; Path=/");
  });

  it("does not retroactively parse direct Set-Cookie mutations into response.cookies", () => {
    const withInitial = new NextResponse(null, {
      headers: [["set-cookie", "initial=1; Path=/"]],
    });
    withInitial.headers.append("set-cookie", "appended=2; Path=/");
    withInitial.headers.set("set-cookie", "replaced=3; Path=/");

    expect(withInitial.cookies.get("initial")?.value).toBe("1");
    expect(withInitial.cookies.has("appended")).toBe(false);
    expect(withInitial.cookies.has("replaced")).toBe(false);

    withInitial.cookies.set("jar", "4");
    expect(withInitial.headers.getSetCookie()).toEqual(["initial=1; Path=/", "jar=4; Path=/"]);
    expect(withInitial.headers.get("x-middleware-set-cookie")).toBe(
      "initial=1; Path=/,jar=4; Path=/",
    );

    const emptyBefore = new NextResponse();
    expect(emptyBefore.cookies.getAll()).toEqual([]);
    emptyBefore.headers.set("set-cookie", "direct=1; Path=/");
    expect(emptyBefore.cookies.has("direct")).toBe(false);
    emptyBefore.cookies.delete("gone");
    expect(emptyBefore.cookies.has("direct")).toBe(false);
    expect(emptyBefore.cookies.get("gone")?.value).toBe("");
    expect(emptyBefore.headers.get("set-cookie")).toContain("gone=;");
    expect(emptyBefore.headers.get("x-middleware-set-cookie")).toContain("gone=;");
  });
});
