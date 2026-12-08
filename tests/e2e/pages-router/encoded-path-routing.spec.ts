import { expect, test } from "@playwright/test";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";

const PORT = 4173;

function getRawPath(
  path: string,
): Promise<{ body: string; headers: IncomingHttpHeaders; location?: string; status: number }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "localhost", path, port: PORT }, (res) => {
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

// The unreserved `%61` is canonicalized at the request boundary, so the alias
// is `/about` for routing, middleware, slash redirects, and config headers.
test("canonicalizes unreserved escapes for Pages route, middleware, slash, and header identity in dev", async () => {
  const literal = await getRawPath("/about");
  expect(literal.status).toBe(200);
  expect(literal.headers["x-page-header"]).toBe("about-page");

  const alias = await getRawPath("/%61bout");
  expect(alias.status).toBe(200);
  expect(alias.body).toContain("About");
  expect(alias.headers["x-mw-pathname"]).toBe("/about");
  expect(alias.headers["x-page-header"]).toBe("about-page");

  const slash = await getRawPath("/%61bout/");
  expect(slash.status).toBe(308);
  expect(slash.location).toBe("/about");
});

test("canonicalizes WHATWG dot segments before Pages dev routing and config", async () => {
  const page = await getRawPath("/%2e/about");
  expect(page.status).toBe(200);
  expect(page.headers["x-mw-pathname"]).toBe("/about");
  expect(page.headers["x-page-header"]).toBe("about-page");
  expect(page.body).toContain("About");

  const redirect = await getRawPath("/x/%2e%2e/old-about");
  expect(redirect.status).toBe(308);
  expect(redirect.location).toBe("/about");

  const rewrite = await getRawPath("/x/%2e%2e/before-rewrite");
  expect(rewrite.status).toBe(200);
  expect(rewrite.body).toContain("About");

  for (const escapedDelimiter of ["%2f", "%5c", "%252f"]) {
    expect((await getRawPath(`/x/${escapedDelimiter}/about`)).status).toBe(404);
  }
});

test("decodes Pages dynamic params exactly once in dev", async () => {
  const encodedPercent = await getRawPath("/posts/a%2561");
  expect(encodedPercent.status).toBe(200);
  expect(encodedPercent.body).toMatch(/Post: (?:<!-- -->)?a%61/);

  const encodedSlash = await getRawPath("/posts/b%2Fc");
  expect(encodedSlash.status).toBe(200);
  expect(encodedSlash.body).toMatch(/Post: (?:<!-- -->)?b\/c/);
});

// Next.js builds each catch-all element separately, so `["value", "nested"]`
// is `/value/nested` and `["encoded/value"]` is `/encoded%2Fvalue`.
test("admits only listed catch-all elements for fallback false paths in dev", async () => {
  const listed = await getRawPath("/catchall-optional/value/nested");
  expect(listed.status).toBe(200);
  expect(listed.body).toMatch(/Catch all: (?:<!-- -->)?\[(?:<!-- -->)?value, nested/);

  const listedSlash = await getRawPath("/catchall-optional/encoded%2Fvalue");
  expect(listedSlash.status).toBe(200);
  expect(listedSlash.body).toMatch(/Catch all: (?:<!-- -->)?\[(?:<!-- -->)?encoded\/value/);

  for (const path of ["/catchall-optional/value%2Fnested", "/catchall-optional/encoded/value"]) {
    const unlisted = await getRawPath(path);
    expect({ path, status: unlisted.status }).toEqual({ path, status: 404 });
    expect(unlisted.body).not.toContain("Catch all");
  }

  const buildId = listed.body.match(/"buildId":"([^"]+)"/)?.[1];
  expect(buildId).toBeTruthy();
  for (const path of ["value/nested", "encoded%2Fvalue"]) {
    const data = await getRawPath(`/_next/data/${buildId}/catchall-optional/${path}.json`);
    expect({ path, status: data.status }).toEqual({ path, status: 200 });
  }
  for (const path of ["value%2Fnested", "encoded/value"]) {
    const data = await getRawPath(`/_next/data/${buildId}/catchall-optional/${path}.json`);
    expect({ path, status: data.status, body: data.body }).toEqual({
      path,
      status: 404,
      body: '{"notFound":true}',
    });
  }
});
