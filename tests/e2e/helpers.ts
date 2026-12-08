import fs from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { APIRequestContext, Page, Request, Response } from "@playwright/test";
import { expect } from "@playwright/test";
import { symlinkDir } from "../symlink-dir";

/** Links `target` to `source` unless `target` exists, as another worker may have linked it. */
export function linkIfMissing(source: string, target: string): void {
  try {
    symlinkDir(source, target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
}

/** Links app-basic's dependencies into `fixtureRoot`, but not its Vite caches. */
export async function linkFixtureNodeModules(fixtureRoot: string): Promise<void> {
  const sourceNodeModules = path.resolve(process.cwd(), "tests/fixtures/app-basic/node_modules");
  const targetNodeModules = path.join(fixtureRoot, "node_modules");
  await fs.mkdir(targetNodeModules, { recursive: true });
  for (const name of await fs.readdir(sourceNodeModules)) {
    if (name === ".vite" || name === ".vite-temp") continue;
    symlinkDir(path.join(sourceNodeModules, name), path.join(targetNodeModules, name));
  }
}

/**
 * Wait for a response's body to end, and fail if the page didn't receive it.
 *
 * Chromium sometimes reports a response the page read whole through a stream,
 * as the App Router reads RSC payloads, as failed with net::ERR_ABORTED, and
 * Playwright never settles `response.finished()` for a failed request. Such a
 * request still records its whole body in the page's Resource Timing entry,
 * while a request the page really aborted or cancelled records a size of 0,
 * and a body the server cut short fails with another error. So a failed
 * request counts only when it failed with net::ERR_ABORTED and its own entry
 * shows the body arrived.
 */
export async function waitForResponseEnd(page: Page, response: Response): Promise<void> {
  const request = response.request();
  const failed = await new Promise<boolean>((resolve) => {
    const onFailed = (failedRequest: Request) => {
      if (failedRequest === request) end(true);
    };
    const end = (didFail: boolean) => {
      page.off("requestfailed", onFailed);
      resolve(didFail);
    };
    page.on("requestfailed", onFailed);
    void response.finished().then(
      () => end(false),
      () => end(true),
    );
    // It may have failed before this was called.
    if (request.failure()) end(true);
  });
  if (!failed) return;

  const url = response.url();
  const errorText = request.failure()?.errorText;
  const message = `${url} failed (${errorText}) before the page received its body`;
  // Only the false abort is net::ERR_ABORTED with a body. A body the server
  // cut short fails with another error, such as
  // net::ERR_INCOMPLETE_CHUNKED_ENCODING, even when some of it arrived.
  expect(errorText, message).toBe("net::ERR_ABORTED");

  const startTime = request.timing().startTime;
  await expect
    .poll(
      () =>
        page.evaluate(
          ({ url, startTime, maxDistance }) => {
            // The same URL can be fetched more than once: take this request's
            // entry, the one that started closest to it, and none at all when
            // none started close enough to be its own.
            let closest: PerformanceResourceTiming | undefined;
            let closestDistance = maxDistance;
            for (const entry of performance.getEntriesByName(url, "resource")) {
              const distance = Math.abs(performance.timeOrigin + entry.startTime - startTime);
              if (distance <= closestDistance && entry instanceof PerformanceResourceTiming) {
                closest = entry;
                closestDistance = distance;
              }
            }
            return closest?.encodedBodySize ?? 0;
          },
          // A request's entry starts within about 10ms of Playwright's start
          // time for it.
          { url, startTime, maxDistance: 50 },
        ),
      { message, timeout: 2_000 },
    )
    .toBeGreaterThan(0);
}

export function isAppRouterRscRequestForPath(request: Request, pathname: string): boolean {
  const url = new URL(request.url());
  return (
    url.pathname === pathname && url.searchParams.has("_rsc") && request.headers()["rsc"] === "1"
  );
}

export function isAppRouterServerActionRequestForPath(request: Request, pathname: string): boolean {
  const url = new URL(request.url());
  return (
    request.method() === "POST" &&
    url.pathname === pathname &&
    request.headers()["next-action"] !== undefined
  );
}

/**
 * Wait for Pages Router hydration to complete.
 * Checks for window.__VINEXT_ROOT__.
 */
export async function waitForHydration(page: Page): Promise<void> {
  await page.waitForFunction(() => Boolean(window.__VINEXT_ROOT__));
}

/**
 * Wait for App Router (RSC) hydration to complete.
 * Checks for window.__VINEXT_RSC_ROOT__.
 *
 * Uses expect().toPass() for better error messages on timeout.
 * 10 second timeout matches Next.js hydration expectations.
 */
export async function waitForAppRouterHydration(page: Page): Promise<void> {
  await expect(async () => {
    const ready = await page.evaluate(async () => {
      const runtime = Reflect.get(window, Symbol.for("vinext.navigationRuntime"));
      const hasNavigate =
        typeof runtime === "object" &&
        runtime !== null &&
        "functions" in runtime &&
        typeof runtime.functions === "object" &&
        runtime.functions !== null &&
        "navigate" in runtime.functions &&
        typeof runtime.functions.navigate === "function";
      const hydrated =
        Boolean(window.__VINEXT_RSC_ROOT__) &&
        hasNavigate &&
        typeof window.__VINEXT_HYDRATED_AT === "number";

      if (!hydrated) {
        return false;
      }

      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
      return true;
    });
    expect(ready).toBe(true);
  }).toPass({ timeout: 10_000 });
}

/**
 * Hide both Vite's HMR error overlay and vinext's dev error overlay so their
 * modal backdrops don't intercept page clicks during tests that intentionally
 * trigger an error and then need to interact with the error.tsx fallback
 * (Try Again, navigate away, etc.).
 *
 * Best-effort — silently no-ops if the page isn't ready yet.
 */
export async function disableDevErrorOverlay(page: Page): Promise<void> {
  await page
    .addStyleTag({
      content: `
        vite-error-overlay{display:none !important;pointer-events:none !important;}
        #__vinext_dev_error_overlay_root{display:none !important;pointer-events:none !important;}
      `,
    })
    .catch(() => {
      // best effort
    });
}

/**
 * Drive the `/proxy-external-host-capture` rewrite in the pages-basic and
 * app-basic fixtures (`http://:proxyHost.invalid/host-capture`, `proxyHost`
 * from `?host=`). A decoded capture carrying `#`, `/`, `?` or `@` must not
 * move the proxy off its `.invalid` host to a listener the request names.
 */
export async function expectHostCaptureCannotRetargetProxy(
  request: APIRequestContext,
  base = "",
): Promise<void> {
  const hits: string[] = [];
  const listener = createServer((req, res) => {
    hits.push(`${req.url} cookie=${req.headers.cookie ?? ""}`);
    res.end("attacker listener");
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));

  try {
    const { port } = listener.address() as AddressInfo;
    const proxy = (host: string) =>
      request.get(`${base}/proxy-external-host-capture?host=${encodeURIComponent(host)}`, {
        headers: { cookie: "session=victim-secret", authorization: "Bearer victim-token" },
      });

    // An ordinary host label is still proxied; `tenant.invalid` never resolves.
    expect((await proxy("tenant")).status()).toBe(502);

    for (const host of [`127.0.0.1:${port}/attacker#`, `@127.0.0.1:${port}/attacker?`]) {
      const response = await proxy(host);
      expect(await response.text()).not.toContain("attacker listener");
      expect(response.status()).toBe(500);
    }
    expect(hits).toEqual([]);
  } finally {
    await new Promise<void>((resolve, reject) =>
      listener.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

/**
 * Drive the `/proxy-external-path-capture` rewrite in the pages-basic and
 * app-basic fixtures (`http://127.0.0.1::upstreamPort/public/:file?revision=published`,
 * `file` from `?file=`). A decoded capture must not leave `/public/` or
 * displace `revision=published`. Next.js 16.2.7 sends the same paths, except
 * that it sends a captured `..` literally, which a parsed URL cannot carry.
 */
export async function expectPathCaptureStaysInDestination(
  request: APIRequestContext,
  base = "",
): Promise<void> {
  const received: string[] = [];
  const upstream = createServer((req, res) => {
    received.push(req.url ?? "");
    res.end("upstream");
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  try {
    const { port } = upstream.address() as AddressInfo;
    for (const [query, expectedPath] of [
      ["file=report.txt&revision=draft", "/public/report.txt"],
      [
        `file=${encodeURIComponent("../private/secret.txt")}`,
        "/public/%252E%252E/private/secret.txt",
      ],
      [
        `file=${encodeURIComponent("report.txt?revision=draft&x=")}`,
        "/public/report.txt%3Frevision=draft&x=",
      ],
      [`file=${encodeURIComponent("x#y")}`, "/public/x"],
      [`file=${encodeURIComponent("a\tb")}`, "/public/a%09b"],
    ]) {
      received.length = 0;
      const response = await request.get(`${base}/proxy-external-path-capture?${query}`, {
        headers: { "x-test-upstream-port": String(port) },
      });
      expect(response.status(), query).toBe(200);
      expect(received, query).toHaveLength(1);
      const [path, search = ""] = received[0].split("?", 2);
      expect(path, query).toBe(expectedPath);
      expect(new URLSearchParams(search).getAll("revision"), query).toEqual(["published"]);
    }
  } finally {
    await new Promise<void>((resolve, reject) =>
      upstream.close((error) => (error ? reject(error) : resolve())),
    );
  }
}

/** GET `path` with a raw Host header, which fetch() cannot set. */
export function getWithHost(
  baseURL: string,
  path: string,
  host: string,
  headers: Record<string, string> = {},
): Promise<{ body: string; headers: IncomingHttpHeaders; status: number }> {
  const { hostname, port } = new URL(baseURL);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { headers: { ...headers, host }, host: hostname, path, port },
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

/**
 * POST one body chunk, pause the upload for `stallMs`, then finish it.
 * Resolves with the response, which a server may send before the upload ends.
 */
export function postStalledUpload(
  baseURL: string,
  path: string,
  stallMs: number,
): Promise<{ body: string; status: number }> {
  const { hostname, port } = new URL(baseURL);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        headers: { "content-type": "application/octet-stream" },
        host: hostname,
        method: "POST",
        path,
        port,
      },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ body, status: res.statusCode ?? 0 }));
      },
    );
    req.on("error", reject);
    req.write("first chunk");
    setTimeout(() => req.end("last chunk"), stallMs);
  });
}

/**
 * Start a listener standing in for the external host a middleware rewrite
 * proxies to. Resolves with its `host:port` and the paths it received.
 */
export async function startRewriteUpstream(): Promise<{
  close: () => Promise<void>;
  host: string;
  hits: string[];
}> {
  const hits: string[] = [];
  const listener = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.end("external upstream");
  });
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const { port } = listener.address() as AddressInfo;
  return {
    close: () =>
      new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve())),
      ),
    host: `127.0.0.1:${port}`,
    hits,
  };
}

/**
 * Drive the `/redirect-external-host-capture` redirect in the pages-basic and
 * app-basic fixtures (`https://:redirectHost.example.com/landing`,
 * `redirectHost` from `?host=`). A decoded capture carrying `#`, `/` or `@`
 * must not move the Location off `example.com` to a host the request names.
 */
export async function expectHostCaptureCannotRetargetRedirect(
  request: APIRequestContext,
  base = "",
  headers: Record<string, string> = {},
): Promise<void> {
  const redirect = async (host: string) => {
    const response = await request.get(
      `${base}/redirect-external-host-capture?host=${encodeURIComponent(host)}`,
      { headers, maxRedirects: 0 },
    );
    expect(response.status()).toBe(307);
    return response.headers()["location"];
  };

  expect(new URL(await redirect("tenant")).host).toBe("tenant.example.com");
  for (const host of ["attacker.test#", "attacker.test/", "@attacker.test/"]) {
    const location = await redirect(host);
    expect(URL.canParse(location), location).toBe(false);
  }
}
