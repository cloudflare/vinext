/**
 * Ported from Next.js: test/unit/web-runtime/next-response.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/unit/web-runtime/next-response.test.ts
 *
 * The unit project rejects unmocked network requests, so the "can be cloned"
 * case serves https://example.vercel.sh from an MSW handler.
 */
import { http, HttpResponse } from "msw";
import { expect, it } from "vite-plus/test";
import { NextResponse } from "../../packages/vinext/src/shims/server.js";
import { server } from "../_msw/server.js";

const toJSON = async (response: Response) => ({
  body: await response.json(),
  contentType: response.headers.get("content-type"),
  status: response.status,
});

it("automatically parses and formats JSON", async () => {
  expect(await toJSON(NextResponse.json({ message: "hello!" }))).toMatchObject({
    contentType: "application/json",
    body: { message: "hello!" },
  });

  expect(await toJSON(NextResponse.json({ status: "success" }, { status: 201 }))).toMatchObject({
    contentType: "application/json",
    body: { status: "success" },
    status: 201,
  });

  expect(
    await toJSON(NextResponse.json({ error: { code: "bad_request" } }, { status: 400 })),
  ).toMatchObject({
    contentType: "application/json",
    body: { error: { code: "bad_request" } },
    status: 400,
  });

  expect(await toJSON(NextResponse.json(null))).toMatchObject({
    contentType: "application/json",
    body: null,
  });

  expect(await toJSON(NextResponse.json(""))).toMatchObject({
    contentType: "application/json",
    body: "",
  });
});

it("can be cloned", async () => {
  server.use(
    http.get(
      "https://example.vercel.sh/",
      () =>
        new HttpResponse("<!doctype html><html><body><h1>Example Domain</h1></body></html>", {
          headers: { "content-type": "text/html; charset=utf-8", server: "Vercel" },
        }),
    ),
  );

  const fetchResponse = await fetch("https://example.vercel.sh");
  const newResponse = new NextResponse(fetchResponse.body, fetchResponse);
  expect(await newResponse.text()).toContain("Example Domain");
  expect(Object.fromEntries(newResponse.headers)).toMatchObject({
    server: "Vercel",
  });
});

it("can return JSON", async () => {
  const response = NextResponse.json({ hello: "world" });
  expect(await response.json()).toEqual({ hello: "world" });
});
