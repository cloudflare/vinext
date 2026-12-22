import { request as httpRequest } from "node:http";
import { test, expect } from "@playwright/test";

const BASE = "http://localhost:4176";

// Playwright's request context won't frame a GET body, so use node:http. Send an
// empty chunked body: wrangler dev's proxy drops `Content-Length: 0`, and body bytes
// the Worker never reads can make the proxy's forwarding fetch fail, which takes
// wrangler dev down.
function sendFramed(
  method: "GET" | "HEAD",
  path: string,
): Promise<{
  body: string;
  headers: Record<string, string | string[] | undefined>;
  status: number;
}> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "localhost", port: 4176, path, method, headers: { "transfer-encoding": "chunked" } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ body, headers: res.headers, status: res.statusCode ?? 0 }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

// fetch() and Playwright's request context refuse TRACE, so send it raw.
function sendMethod(method: string, path: string): Promise<{ body: string; status: number }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "localhost", port: 4176, path, method }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ body, status: res.statusCode ?? 0 }));
    });
    req.on("error", reject);
    req.end();
  });
}

test.describe("Cloudflare Workers API Routes", () => {
  test("GET /api/hello returns JSON", async ({ request }) => {
    const response = await request.get(`${BASE}/api/hello`);

    expect(response.status()).toBe(200);
    const json = await response.json();
    expect(json.message).toBe("Hello from vinext on Cloudflare Workers!");
  });

  test("API route reports Cloudflare-Workers runtime", async ({ request }) => {
    const response = await request.get(`${BASE}/api/hello`);
    const json = await response.json();

    expect(json.runtime).toBe("Cloudflare-Workers");
  });

  test("API route returns proper content-type", async ({ request }) => {
    const response = await request.get(`${BASE}/api/hello`);
    const contentType = response.headers()["content-type"];

    expect(contentType).toContain("application/json");
  });

  // Ported from Next.js: test/e2e/edge-can-use-wasm-files/index.test.ts
  // https://github.com/vercel/next.js/blob/canary/test/e2e/edge-can-use-wasm-files/index.test.ts
  test("API route can use a wasm module", async ({ request }) => {
    const response = await request.get(`${BASE}/api/wasm`);

    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({ result: 42 });
  });

  // Workers gives a GET/HEAD with body framing (Content-Length or Transfer-Encoding)
  // a non-null body, even an empty one. Next.js nulls GET/HEAD bodies before user
  // code runs (NextRequestAdapter), so middleware, route handlers and edge API routes
  // must all see a null body, and rebuilding the route handler's request must not throw.
  test("a framed GET reaches user code with a null body", async () => {
    const response = await sendFramed("GET", "/api/framed-get");

    expect(response.status).toBe(200);
    expect(response.headers["x-mw-body-null"]).toBe("true");
    expect(JSON.parse(response.body)).toEqual({
      bodyNull: true,
      requestBodyNull: true,
      nextRequestBodyNull: true,
    });
  });

  test("a framed HEAD reaches the route handler with a null body", async () => {
    const response = await sendFramed("HEAD", "/api/framed-get");

    expect(response.status).toBe(200);
    expect(response.headers["x-mw-body-null"]).toBe("true");
    expect(response.headers["x-route-body-null"]).toBe("true");
  });

  test("a framed GET reaches an edge API route with a null body", async () => {
    const response = await sendFramed("GET", "/api/framed-get-edge");

    expect(response.status).toBe(200);
    expect(response.headers["x-mw-body-null"]).toBe("true");
    expect(JSON.parse(response.body)).toEqual({ bodyNull: true });
  });

  test("an edge API route sends only Set-Cookie for NextResponse cookies", async ({ request }) => {
    const response = await request.get(`${BASE}/api/edge-next-response-cookie`);

    expect(response.status()).toBe(200);
    expect(
      response
        .headersArray()
        .filter(({ name }) => name.toLowerCase() === "set-cookie")
        .map(({ value }) => value),
    ).toEqual(["edge-session=abc123; Path=/; HttpOnly"]);
    expect(response.headers()["x-middleware-set-cookie"]).toBeUndefined();
  });

  // Ported from Next.js: test/e2e/app-dir/app-routes/app-custom-routes.test.ts
  // https://github.com/vercel/next.js/pull/102709
  test("a route handler answers TRACE with 405", async () => {
    const response = await sendMethod("TRACE", "/api/hello");

    expect(response.status).toBe(405);
    expect(response.body).toBe("");
  });

  // Issue #2557: re-wrapping a Proxy turned its URL into "[object Request]" on
  // workerd, so fetch-router libraries (oRPC, Hono) failed with 500.
  for (const route of ["rewrap-request", "rewrap-request-force-dynamic"]) {
    test(`new Request(request, init) keeps the request in /api/${route}`, async ({ request }) => {
      const response = await request.post(`${BASE}/api/${route}?x=1`, { data: "hello" });

      expect(response.status(), await response.text()).toBe(200);
      expect(await response.json()).toEqual({
        url: `${BASE}/api/${route}?x=1`,
        method: "POST",
        body: "hello",
      });
    });
  }

  test("new Request(request) copies the static request in a force-static route", async ({
    request,
  }) => {
    const response = await request.post(`${BASE}/api/rewrap-request-force-static?x=1`, {
      data: "hello",
      headers: { "x-test": "header" },
    });

    expect(response.status(), await response.text()).toBe(200);
    expect(await response.json()).toEqual({
      url: "http://localhost:3000/api/rewrap-request-force-static",
      method: "POST",
      body: "",
      header: null,
    });
  });

  test("new Request(request) copies the request in a dynamic = error route", async ({
    request,
  }) => {
    const response = await request.post(`${BASE}/api/rewrap-request-error?x=1`, {
      data: "hello",
      headers: { "x-test": "header" },
    });

    expect(response.status(), await response.text()).toBe(200);
    expect(await response.json()).toEqual({
      url: `${BASE}/api/rewrap-request-error?x=1`,
      method: "POST",
      body: "hello",
      error: expect.stringContaining("request.headers"),
    });
  });
});
