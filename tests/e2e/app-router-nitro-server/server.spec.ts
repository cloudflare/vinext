import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test, expect } from "@playwright/test";
import { getWithHost, startRewriteUpstream } from "../helpers";

const FIXTURE_PUBLIC = path.resolve(process.cwd(), "tests/fixtures/app-router-nitro-server/public");

// tests/fixtures/app-router-nitro-server built with `vite build` and served by
// Nitro's Node server, which serves the static output itself.

test.describe("App Router on Nitro (node server)", () => {
  test("renders a page", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator("h1")).toHaveText("App Router on Nitro");
  });

  // Vite's build manifests map source files to chunks; the Node server and
  // Cloudflare keep them private too.
  test("doesn't serve Vite's build manifest", async ({ request }) => {
    const response = await request.get("/.vite/manifest.json");
    expect(response.status()).toBe(404);
    expect(await response.text()).not.toContain('"isEntry"');
  });

  test("runs middleware before serving a public file", async ({ request }) => {
    const response = await request.get("/hello.txt");
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("text/plain");
    expect(response.headers()["x-vinext-middleware"]).toBe("active");
    expect(await response.text()).toBe("Hello from public/\n");
  });

  test("lets middleware answer a request for a public file", async ({ request }) => {
    const response = await request.get("/blocked.txt");
    expect(response.status()).toBe(403);
    expect(await response.json()).toEqual({ middleware: true });
  });

  // h3 resolves these to /blocked.txt before Nitro's static handler looks
  // them up.
  test("runs middleware for an encoded path to a public file", async ({ request }) => {
    for (const path of ["/blocked.txt%5C", "/blocked%09.txt", "/x%5C..%5Cblocked.txt"]) {
      const response = await request.get(path);
      expect(response.status(), path).toBe(404);
      expect(response.headers()["x-vinext-middleware"], path).toBe("active");
    }
  });

  test("serves a public file with # in its name", async ({ request }) => {
    const response = await request.get("/a%23b.txt");
    expect(response.status()).toBe(200);
    expect(response.headers()["x-vinext-middleware"]).toBe("active");
    expect(await response.text()).toBe("Hash in the name\n");
  });

  // HTTP clients drop a fragment, but Nitro's Node server keeps a literal `#`
  // in the request target, and its static handler would serve public/a#b.txt.
  // vinext reads the `#` as a fragment and answers 404 after middleware.
  test("runs middleware for a request target with a literal #", async ({ baseURL }) => {
    const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
      http
        .get({ host: "localhost", port: new URL(baseURL!).port, path: "/a#b.txt" }, (res) => {
          res.resume();
          resolve(res);
        })
        .on("error", reject);
    });
    expect(response.statusCode).toBe(404);
    expect(response.headers["x-vinext-middleware"]).toBe("active");
  });

  // Nitro's Node server keeps a `#fragment` sent on the request line; Next.js
  // drops it before handlers run, so it never reaches the pathname-keyed entry.
  test("drops a request-line fragment before a cached route handler", async ({
    baseURL,
    request,
  }) => {
    const planted = await new Promise<string>((resolve, reject) => {
      http
        .get(
          { host: "localhost", port: new URL(baseURL!).port, path: "/api/url-fragment#planted" },
          (res) => {
            let body = "";
            res.setEncoding("utf8");
            res.on("data", (chunk: string) => (body += chunk));
            res.on("end", () => resolve(body));
          },
        )
        .on("error", reject);
    });
    expect(JSON.parse(planted)).toEqual({ pathname: "/api/url-fragment", hash: "" });

    const visitor = await request.get("/api/url-fragment");
    expect(await visitor.json()).toEqual({ pathname: "/api/url-fragment", hash: "" });
  });

  test("serves a public file that a rewrite resolves to", async ({ request }) => {
    const response = await request.get("/rewrite-to-public");
    expect(response.status()).toBe(200);
    expect(response.headers()["content-type"]).toContain("text/plain");
    expect(response.headers()["x-vinext-middleware"]).toBe("active");
    expect(await response.text()).toBe("Hello from public/\n");
  });

  test("serves a public file that middleware's matcher excludes", async ({ request }) => {
    const response = await request.get("/unmatched.txt");
    expect(response.status()).toBe(200);
    expect(response.headers()["x-vinext-middleware"]).toBeUndefined();
    expect(await response.text()).toBe("Served without middleware\n");
  });

  // As in Next.js, a directory's index.html is served only at its own path.
  test("serves a public index.html only at its own path", async ({ request }) => {
    const file = await request.get("/docs/index.html");
    expect(file.status()).toBe(200);
    expect(file.headers()["x-vinext-middleware"]).toBe("active");
    expect(await file.text()).toContain("Docs from public/");

    const directory = await request.get("/docs");
    expect(directory.status()).toBe(404);
    expect(await directory.text()).not.toContain("Docs from public/");
  });

  // Next.js decides whether a middleware rewrite is external against its own
  // hostname and port. Nitro's Node server builds the request URL from the
  // Host header, which must not make a rewrite to the host it names internal
  // and serve the target path without middleware's check for it.
  test("a Host header cannot turn an external middleware rewrite into an internal one", async ({
    baseURL,
  }) => {
    const upstream = await startRewriteUpstream();
    try {
      const attack = await getWithHost(baseURL!, "/legacy/blocked.txt", upstream.host, {
        "x-legacy-origin": `http://${upstream.host}`,
      });
      expect({ status: attack.status, body: attack.body }).toEqual({
        status: 200,
        body: "external upstream",
      });
      expect(upstream.hits).toEqual(["/blocked.txt"]);
    } finally {
      await upstream.close();
    }

    // Middleware's `new URL(path, request.url)` rewrites stay internal for any Host.
    const rewritten = await getWithHost(baseURL!, "/rewrite-to-hello", "public.example");
    expect({ status: rewritten.status, body: rewritten.body }).toEqual({
      status: 200,
      body: "Hello from public/\n",
    });
  });
  // Like the App Router Worker and `vinext start`, and Next.js'
  // fetchInternalImage, the image endpoint serves the source it fetches
  // in-process instead of redirecting to it.
  test("serves a /_next/image source with the image headers instead of redirecting", async ({
    request,
  }) => {
    const response = await request.get("/_next/image?url=%2Fpixel.png&w=64&q=75", {
      maxRedirects: 0,
    });
    expect(response.status()).toBe(200);
    expect(response.headers()["location"]).toBeUndefined();
    expect(response.headers()["content-type"]).toBe("image/png");
    expect(response.headers()["x-content-type-options"]).toBe("nosniff");
    // Middleware ran for the image endpoint, and its headers go with the image.
    expect(response.headers()["x-vinext-middleware"]).toBe("active");
    const file = fs.readFileSync(path.join(FIXTURE_PUBLIC, "pixel.png"));
    expect(Buffer.from(await response.body()).equals(file)).toBe(true);
  });

  // As the App Router Worker registers it, the optimizer vite.config.ts
  // configures (image-optimizer.ts) transforms the source.
  test("runs the configured image optimizer for /_next/image", async ({ request }) => {
    const response = await request.get("/_next/image?url=%2Fpixel.png&w=64&q=75");
    expect(response.status()).toBe(200);
    expect(response.headers()["x-test-image-optimizer"]).toBe("w=64;q=75");
    expect(response.headers()["content-type"]).toBe("image/png");
  });

  // The image endpoint fetches its source in-process. That source request,
  // like a direct one, decides whether a middleware rewrite is external
  // against the server's own origin, never the one the Host header names, so
  // a rewrite to the host it names stays external.
  test("a Host header cannot turn an image source's external rewrite into an internal one", async ({
    baseURL,
  }) => {
    const upstream = await startRewriteUpstream();
    try {
      const attack = await getWithHost(
        baseURL!,
        `/_next/image?url=${encodeURIComponent(`/proxy/${upstream.host}/pixel.png`)}&w=64&q=75`,
        upstream.host,
      );
      // The upstream's text is not an image.
      expect(attack.status).toBe(400);
      expect(attack.headers["content-type"]).not.toBe("image/png");
      expect(upstream.hits).toEqual(["/pixel.png"]);
    } finally {
      await upstream.close();
    }
  });
});
