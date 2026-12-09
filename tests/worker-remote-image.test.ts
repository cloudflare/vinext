import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { fetchWorkerRemoteImage } from "../packages/vinext/src/server/worker-remote-image.js";
import { handleWorkerImageOptimization } from "../packages/vinext/src/server/worker-image-optimization.js";

// Next.js' default loader sends a remote src images.remotePatterns allows
// through /_next/image, which fetches it like fetchExternalImage in
// packages/next/src/server/image-optimizer.ts. Workers fetch it with
// fetch(), checking each hop they can check (cloudflare/vinext#2699).

const INVALID_UPSTREAM = '"url" parameter is valid but upstream response is invalid';
const NOT_ALLOWED = '"url" parameter is not allowed';
const PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "base64",
  ),
);

const options = (fetchImpl: typeof fetch, overrides = {}) => ({
  dangerouslyAllowLocalIP: false,
  maximumResponseBody: 50_000_000,
  maximumRedirects: 3,
  fetch: fetchImpl,
  ...overrides,
});

function fetchMock(answer: (url: string) => Response) {
  return vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) =>
    answer(typeof input === "string" ? input : input instanceof URL ? input.href : input.url),
  );
}

describe("fetchWorkerRemoteImage", () => {
  it("fetches the source without following redirects itself", async () => {
    const fetchImpl = fetchMock(
      () =>
        new Response(PNG, {
          headers: {
            "Content-Type": "image/png",
            "Cache-Control": "public, max-age=600",
            "Set-Cookie": "cdn=1",
          },
        }),
    );

    const response = await fetchWorkerRemoteImage(
      "https://cdn.example.com/a.png",
      options(fetchImpl),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("image/png");
    expect(response.headers.get("Cache-Control")).toBe("public, max-age=600");
    expect(response.headers.get("Set-Cookie")).toBeNull();
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
    expect(fetchImpl.mock.calls[0][1]?.redirect).toBe("manual");
  });

  it("rejects a private IP literal or localhost host unless dangerouslyAllowLocalIP", async () => {
    for (const href of [
      "http://127.0.0.1/a.png",
      "http://10.0.0.5/a.png",
      "http://[::1]/a.png",
      "http://[::ffff:127.0.0.1]/a.png",
      "http://0x7f000001/a.png",
      "http://localhost/a.png",
      "http://images.localhost./a.png",
    ]) {
      const fetchImpl = fetchMock(() => new Response(PNG));
      const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
      const denied = await fetchWorkerRemoteImage(href, options(fetchImpl));
      consoleError.mockRestore();
      expect(denied.status, href).toBe(400);
      expect(await denied.text(), href).toBe(NOT_ALLOWED);
      expect(fetchImpl, href).not.toHaveBeenCalled();

      const allowed = await fetchWorkerRemoteImage(
        href,
        options(fetchImpl, { dangerouslyAllowLocalIP: true }),
      );
      expect(allowed.status, href).toBe(200);
    }
  });

  it("checks every redirect hop before fetching it", async () => {
    const fetchImpl = fetchMock(
      () =>
        new Response(null, { status: 302, headers: { Location: "http://169.254.169.254/latest" } }),
    );
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await fetchWorkerRemoteImage(
      "https://cdn.example.com/a.png",
      options(fetchImpl),
    );
    consoleError.mockRestore();

    expect(response.status).toBe(400);
    expect(await response.text()).toBe(NOT_ALLOWED);
    expect(fetchImpl).toHaveBeenCalledOnce();

    const toFtp = fetchMock(
      () => new Response(null, { status: 301, headers: { Location: "ftp://cdn.example.com/a" } }),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      (await fetchWorkerRemoteImage("https://cdn.example.com/a.png", options(toFtp))).status,
    ).toBe(400);
    vi.restoreAllMocks();
  });

  it("follows relative redirects up to images.maximumRedirects, then answers 508", async () => {
    const follows = fetchMock((url) =>
      url.endsWith("/final.png")
        ? new Response(PNG, { headers: { "Content-Type": "image/png" } })
        : new Response(null, { status: 307, headers: { Location: "/final.png" } }),
    );
    const followed = await fetchWorkerRemoteImage(
      "https://cdn.example.com/a.png",
      options(follows),
    );
    expect(followed.status).toBe(200);
    expect(
      follows.mock.calls.map(([url]) => (url instanceof Request ? url.url : url.toString())),
    ).toEqual(["https://cdn.example.com/a.png", "https://cdn.example.com/final.png"]);

    const loops = fetchMock(
      () => new Response(null, { status: 302, headers: { Location: "/again.png" } }),
    );
    const looped = await fetchWorkerRemoteImage(
      "https://cdn.example.com/a.png",
      options(loops, { maximumRedirects: 2 }),
    );
    expect(looped.status).toBe(508);
    expect(await looped.text()).toBe(INVALID_UPSTREAM);
    expect(loops).toHaveBeenCalledTimes(3);
  });

  it("answers the upstream status, 413 past maximumResponseBody, and 400 for an empty body", async () => {
    for (const [answer, status, maximumResponseBody] of [
      [() => new Response("missing", { status: 404 }), 404, 50_000_000],
      [() => new Response(new Uint8Array(64)), 413, 32],
      [() => new Response(new Uint8Array(64), { headers: { "Content-Length": "64" } }), 413, 32],
      [() => new Response(""), 400, 50_000_000],
    ] as const) {
      const response = await fetchWorkerRemoteImage(
        "https://cdn.example.com/a.png",
        options(fetchMock(answer), { maximumResponseBody }),
      );
      expect(response.status).toBe(status);
      expect(await response.text()).toBe(INVALID_UPSTREAM);
    }
  });
});

describe("handleWorkerImageOptimization", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("serves a remote source images.remotePatterns allows, and rejects one it does not", async () => {
    const fetchImpl = fetchMock(
      () => new Response(PNG, { headers: { "Content-Type": "image/png" } }),
    );
    vi.stubGlobal("fetch", fetchImpl);
    const fetchLocalSource = vi.fn(async () => new Response("local"));
    const imageConfig = {
      remotePatterns: [{ protocol: "https" as const, hostname: "cdn.example.com" }],
    };
    const request = (source: string) =>
      new Request(`https://example.com/_next/image?url=${encodeURIComponent(source)}&w=64&q=75`, {
        headers: { Accept: "image/webp" },
      });

    const allowed = await handleWorkerImageOptimization(
      request("https://cdn.example.com/a.png"),
      fetchLocalSource,
      [64],
      imageConfig,
    );
    expect(allowed.status).toBe(200);
    expect(allowed.headers.get("Content-Type")).toBe("image/png");
    expect(new Uint8Array(await allowed.arrayBuffer())).toEqual(PNG);

    const denied = await handleWorkerImageOptimization(
      request("https://elsewhere.example.com/a.png"),
      fetchLocalSource,
      [64],
      imageConfig,
    );
    expect(denied.status).toBe(400);
    expect(fetchImpl).toHaveBeenCalledOnce();
    expect(fetchLocalSource).not.toHaveBeenCalled();
  });
});
