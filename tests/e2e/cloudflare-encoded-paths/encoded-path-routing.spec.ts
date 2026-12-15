import { expect, test } from "@playwright/test";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";

function getRawPath(
  path: string,
  headers?: Record<string, string>,
): Promise<{ body: string; headers: IncomingHttpHeaders; location?: string; status: number }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "localhost", path, port: 4197, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () =>
        resolve({
          body,
          headers: res.headers,
          location: Array.isArray(res.headers.location)
            ? res.headers.location[0]
            : res.headers.location,
          status: res.statusCode ?? 0,
        }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

test("keeps lazy Route Handler params stable across first and later Worker requests", async ({
  request,
}) => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await request.get("/encoded-parity/handler/a%2561/b%2Fc");
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({ path: ["a%61", "b/c"] });
  }

  const optional = await request.get("/encoded-parity/handler");
  expect(await optional.json()).toEqual({ path: null });
});

test("does not treat a route handler's reflected static-file header as a Worker asset signal", async ({
  request,
}) => {
  // Next.js serves public files from a filesystem route match in router-server.ts;
  // an application response header never changes a Route Handler into that match.
  const reflected = await request.get("/api/reflect-static-file-header", {
    headers: { "x-vinext-static-file": "/internal-header-secret.txt" },
  });
  expect(reflected.status()).toBe(200);
  expect(reflected.headers()["x-vinext-static-file"]).toBe("/internal-header-secret.txt");
  expect(reflected.headers().vary).toContain("RSC");
  expect(await reflected.text()).toBe("route handler body");
});

// run_worker_first sends public files through middleware, which sees the raw
// and once-decoded pathname. A double-encoded alias must not reach the file.
test("does not serve a middleware-protected public file through a double-encoded alias", async () => {
  const direct = await getRawPath("/members%20only/confidential.txt");
  expect(direct.status).toBe(403);
  expect(direct.body).toBe("blocked by middleware");

  const alias = await getRawPath("/members%2520only/confidential.txt");
  expect(alias.status).toBe(404);
  expect(alias.body).not.toContain("members-only public file");
});

// Verified against Next.js 16.2.7 `next start` (webpack and Turbopack): the
// pathname decoded once names the file, so the double-encoded spelling serves
// public/members%20only/twin.txt, a file of its own that middleware doesn't
// protect, and never public/members only/twin.txt.
test("serves a public file whose name holds a literal percent escape", async () => {
  const direct = await getRawPath("/members%20only/twin.txt");
  expect(direct.status).toBe(403);

  const literal = await getRawPath("/members%2520only/twin.txt");
  expect(literal.status).toBe(200);
  expect(literal.body).toBe("literal percent twin\n");
});

test("keeps direct and middleware-rewritten Worker App Page params canonical", async ({
  request,
}) => {
  for (const pathname of [
    "/encoded-parity/page/a%2561/b%2Fc",
    "/encoded-parity/rewrite/a%2561/b%2Fc",
  ]) {
    const response = await request.get(pathname);
    expect(response.status()).toBe(200);
    expect(await response.text()).toContain('["a%2561","b%2Fc"]');
  }
});

test("routes hybrid Pages by the raw Worker pathname", async () => {
  const response = await getRawPath("/pages-encoded-parity/a%2561");
  expect(response.status).toBe(200);
  expect(response.body).toContain('data-slug="a%61"');

  // An unreserved escape in a static Pages segment is canonicalized at the
  // Worker boundary, so it names the literal segment.
  const alias = await getRawPath("/%70ages-encoded-parity/a");
  expect(alias.status).toBe(200);
  expect(alias.body).toContain('data-slug="a"');
});

// Middleware matches the raw path and one decode of it. Next.js decodes at most
// once, so a double-encoded static segment must not reach the Pages page or
// API route that its decoded-twice spelling names.
test("keeps double-encoded static aliases out of hybrid Pages routing", async () => {
  const api = await getRawPath("/api/ping");
  expect(api.status).toBe(200);
  expect(api.body).toContain('"ok":true');

  const apiAlias = await getRawPath("/api/%2570ing");
  expect(apiAlias.status).toBe(404);
  expect(apiAlias.body).not.toContain('"ok":true');

  const pageAlias = await getRawPath("/%2570ages-encoded-parity/a");
  expect(pageAlias.status).toBe(404);
  expect(pageAlias.body).not.toContain("Pages encoded parity");
});

test("enforces canonical dynamicParams=false values on Workers", async () => {
  const allowed = await getRawPath("/encoded-parity/static/a%252Fb");
  expect(allowed.status).toBe(200);
  expect(allowed.body).toContain("a%252Fb");

  const alias = await getRawPath("/encoded-parity/static/a%2Fb");
  expect(alias.status).toBe(404);
});

test("routes Worker unreserved aliases as their decoded static pages", async () => {
  const about = await getRawPath("/%61bout");
  expect(about.status).toBe(200);
  expect(about.body).toContain("About");

  const admin = await getRawPath("/%61dmin");
  expect(admin.status).toBe(200);
  expect(admin.body).toContain("Worker admin content");
});

test("canonicalizes Worker unreserved aliases for slash and config-header identity", async () => {
  const literal = await getRawPath("/about");
  expect(literal.status).toBe(200);
  expect(literal.headers["x-page-header"]).toBe("about-page");

  const alias = await getRawPath("/%61bout");
  expect(alias.status).toBe(200);
  expect(alias.headers["x-page-header"]).toBe("about-page");

  const slash = await getRawPath("/%61bout/");
  expect(slash.status).toBe(308);
  expect(slash.location).toBe("/about");
});

test("canonicalizes WHATWG dot segments before App Worker routing and config", async () => {
  const page = await getRawPath("/%2e/about");
  expect(page.status).toBe(200);
  expect(page.headers["x-page-header"]).toBe("about-page");
  expect(page.body).toContain("About");

  const redirect = await getRawPath("/x/%2e%2e/old-about");
  expect(redirect.status).toBe(308);
  expect(redirect.location).toBe("/about");

  const rewrite = await getRawPath("/x/%2e%2e/rewrite-about");
  expect(rewrite.status).toBe(200);
  expect(rewrite.body).toContain("About");

  for (const escapedDelimiter of ["%2f", "%5c", "%252f"]) {
    expect((await getRawPath(`/x/${escapedDelimiter}/about`)).status).toBe(404);
  }
});

test("matches Worker config sources through percent-encoded unreserved aliases", async () => {
  const literalRewrite = await getRawPath("/rewrite-about");
  expect(literalRewrite.status).toBe(200);
  expect(literalRewrite.body).toContain("About");

  const encodedRewrite = await getRawPath("/%72ewrite-about");
  expect(encodedRewrite.status).toBe(200);
  expect(encodedRewrite.body).toContain("About");

  const literalRedirect = await getRawPath("/old-about");
  expect(literalRedirect.status).toBe(308);
  expect(literalRedirect.location).toBe("/about");

  const encodedRedirect = await getRawPath("/%6Fld-about");
  expect(encodedRedirect.status).toBe(308);
  expect(encodedRedirect.location).toBe("/about");
});

test("preserves raw redirect captures on Workers", async () => {
  const response = await getRawPath("/repeat-redirect/a%252Fb");

  expect(response.status).toBe(307);
  expect(response.location).toBe("/blog/a%252Fb/a%252Fb");
});

// Next.js 308s any raw path containing a backslash or a repeated slash to the
// collapsed path (base-server.ts / resolve-routes.ts); encoded leading
// delimiters stay a 404.
test("redirects repeated slashes and backslashes like Next.js on Workers", async () => {
  for (const [path, location] of [
    ["//", "/"],
    ["//?a=1", "/?a=1"],
    ["//evil.com", "/evil.com"],
    ["///evil.com", "/evil.com"],
    ["/\\evil.com", "/evil.com"],
    ["/about//", "/about/"],
  ] as const) {
    const response = await getRawPath(path);
    expect({ path, status: response.status, location: response.location }).toEqual({
      path,
      status: 308,
      location,
    });
  }
  for (const path of ["/%2F", "/%5C", "/%2F/evil.com", "/.//%2Fevil.com"]) {
    expect({ path, status: (await getRawPath(path)).status }).toEqual({ path, status: 404 });
  }
});

// An unreserved escape is canonicalized at the Worker boundary, so an encoded
// spelling of a static page beside a dynamic sibling is the static page.
test("renders the static page for an unreserved alias beside a dynamic sibling on Workers", async () => {
  for (const [pathname, headers] of [
    ["/encoded-parity/sibling/%6Eew", undefined],
    ["/encoded-parity/sibling/%6Eew?_rsc", { RSC: "1" }],
  ] as const) {
    const encoded = await getRawPath(pathname, headers);
    expect(encoded.status).toBe(200);
    expect(encoded.body).toContain("static sibling new");
    expect(encoded.body).not.toContain("dynamic sibling");
  }

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const literal = await getRawPath("/encoded-parity/sibling/new");
    expect(literal.status).toBe(200);
    expect(literal.body).toContain("static sibling new");
    expect(literal.body).not.toContain("dynamic sibling");
  }
});

test("renders an encoded draft-mode request with its canonical page on Workers", async () => {
  const enabled = await getRawPath("/api/draft-enable");
  expect(enabled.status).toBe(200);
  const setCookie = enabled.headers["set-cookie"] ?? [];
  const cookie = setCookie.map((value) => value.split(";")[0]).join("; ");
  expect(cookie).toContain("__prerender_bypass=");

  const encoded = await getRawPath("/encoded-parity/sibling/%6Eew", { cookie });
  expect(encoded.status).toBe(200);
  expect(encoded.body).toContain("static sibling new");
  expect(encoded.body).not.toContain("dynamic sibling");
});

// The spelling a browser sends for `/café` is the page's own pathname, so it
// needs no prerender. `%63` is an unreserved `c`, so `%63af%C3%A9` is that
// spelling too. Lowercase hex in a non-ASCII escape is not canonicalized.
test("reaches a non-ASCII static page beside its dynamic sibling on Workers", async () => {
  for (const pathname of [
    "/encoded-parity/sibling/caf%C3%A9",
    "/encoded-parity/sibling/%63af%C3%A9",
  ]) {
    const response = await getRawPath(pathname);
    expect(response.status).toBe(200);
    expect(response.body).toContain("static sibling café");
    expect(response.body).not.toContain("dynamic sibling");
  }

  for (const pathname of ["/encoded-parity/sibling/caf%c3%a9"]) {
    const alias = await getRawPath(pathname);
    expect(alias.status).toBe(200);
    expect(alias.body).toContain("dynamic sibling");
    expect(alias.body).not.toContain("static sibling café");
  }
});

// A middleware pathname check guards every unreserved-escaped spelling of
// the page, which is canonicalized before middleware runs.
test("runs the middleware pathname guard for encoded spellings of a request-time page on Workers", async () => {
  for (const [pathname, headers] of [
    ["/encoded-parity/sibling/guarded", undefined],
    ["/encoded-parity/sibling/guarded?_rsc", { RSC: "1" }],
  ] as const) {
    const direct = await getRawPath(pathname, headers);
    expect({ pathname, status: direct.status }).toEqual({ pathname, status: 403 });
  }

  for (const [pathname, headers] of [
    ["/encoded-parity/sibling/%67uarded", undefined],
    ["/encoded-parity/sibling/guarde%64?view=secret", undefined],
    ["/encoded-parity/sibling/%67uarded?_rsc", { RSC: "1" }],
  ] as const) {
    const encoded = await getRawPath(pathname, headers);
    expect({ pathname, status: encoded.status }).toEqual({ pathname, status: 403 });
    expect(encoded.body).not.toContain("dynamic sibling guarded");
    expect(encoded.body).not.toContain("guarded sibling page");
  }
});

test("routes unreserved aliases to their static pages on Workers", async () => {
  const forceDynamic = await getRawPath("/encoded-parity/sibling/%6Cive");
  expect(forceDynamic.status).toBe(200);
  expect(forceDynamic.body).toContain("forced dynamic page live");
  expect(forceDynamic.body).not.toContain("dynamic sibling live");
  const forceDynamicLiteral = await getRawPath("/encoded-parity/sibling/live");
  expect(forceDynamicLiteral.body).toContain("forced dynamic page live");

  // Static segments below a dynamic parent match the canonical path.
  const encodedMember = await getRawPath("/encoded-parity/member/bob/%73ettings");
  expect(encodedMember.status).toBe(200);
  expect(encodedMember.body).toContain("settings for bob");
  expect(encodedMember.body).not.toContain("tab settings");
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const literal = await getRawPath("/encoded-parity/member/bob/settings");
    expect(literal.status).toBe(200);
    expect(literal.body).toContain("settings for bob");
    expect(literal.body).not.toContain("tab settings");
  }
});
