import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  finalizeResponseStorePrerenderOutput,
  readResponseStorePrerenderOutput,
  uploadResponseStorePrerenderOutput,
} from "../packages/cloudflare/src/cache/response-store-prerender-output.js";
import {
  decodeResponseStoreSeedEntries,
  encodeResponseStoreSeedEntries,
  RESPONSE_STORE_SEED_PATH,
  responseStoreSeedSecretMatches,
} from "../packages/cloudflare/src/cache/response-store-seed.js";
import { createResponseStoreSeeder } from "../packages/cloudflare/src/deploy.js";
import { appIsrFallbackShellKey } from "../packages/vinext/src/server/isr-cache.js";

// With a Workers Response Store, the gateway stores pages and route responses
// as the responses it serves, which `--warm-cache` fills. Fallback shells live
// in the data cache on every backend, and no request warms one, so a deploy
// seeds them through the uploaded version's gateway.

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function write(root: string, file: string, contents: string): void {
  const full = path.join(root, file);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, contents);
}

function createServerDir(): string {
  const serverDir = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-response-store-prerender-"));
  roots.push(serverDir);
  const nextData = JSON.stringify({ props: { pageProps: { a: 1 } }, gsp: true });
  write(
    serverDir,
    "vinext-prerender.json",
    JSON.stringify({
      buildId: "build-rs",
      routes: [
        { route: "/about", status: "rendered", revalidate: 60, router: "app", tags: ["about"] },
        {
          route: "/blog/:slug",
          path: "/blog/[slug]",
          status: "rendered",
          revalidate: 60,
          router: "app",
          fallback: true,
        },
        { route: "/legacy", status: "rendered", revalidate: 30, router: "pages" },
      ],
    }),
  );
  write(serverDir, "vinext-server.json", JSON.stringify({ prerenderSecret: "build-secret" }));
  write(serverDir, "prerendered-routes/about.html", "<html>about</html>");
  write(serverDir, "prerendered-routes/about.rsc", "about-rsc");
  write(serverDir, "prerendered-routes/blog/[slug].html", "<html>shell</html>");
  write(
    serverDir,
    "prerendered-routes/legacy.html",
    `<html><script id="__NEXT_DATA__" type="application/json">${nextData}</script></html>`,
  );
  return serverDir;
}

function readBatch(serverDir: string) {
  const output = readResponseStorePrerenderOutput(serverDir)!;
  return decodeResponseStoreSeedEntries(
    fs.readFileSync(path.join(output.dir, output.files[0]!), "utf8"),
  )!;
}

describe("Response Store prerender output", () => {
  it("writes only the build's fallback shells, with the context a request's write passes", async () => {
    const serverDir = createServerDir();
    const manifest = await finalizeResponseStorePrerenderOutput({ serverDir });
    expect(manifest).toEqual({ files: ["0.json"], entries: 1 });

    const entries = readBatch(serverDir);
    expect(entries.map((entry) => entry.key)).toEqual([
      appIsrFallbackShellKey("/blog/[slug]", "html", "build-rs"),
    ]);
    expect(entries[0]!.value).toMatchObject({ kind: "APP_PAGE", html: "<html>shell</html>" });
    expect(entries[0]!.context).toMatchObject({ revalidate: 60 });
  });

  it("leaves nothing to seed when the build prerendered no fallback shell", async () => {
    const serverDir = createServerDir();
    fs.rmSync(path.join(serverDir, "prerendered-routes/blog"), { recursive: true });
    expect(await finalizeResponseStorePrerenderOutput({ serverDir })).toBeNull();
    expect(readResponseStorePrerenderOutput(serverDir)).toBeNull();
    expect(createResponseStoreSeeder(serverDir, serverDir)).toBeUndefined();
  });

  it("round-trips an entry's bytes", () => {
    const rscData = new TextEncoder().encode("rsc").buffer;
    const segment = new TextEncoder().encode("segment").buffer;
    const [entry] = decodeResponseStoreSeedEntries(
      encodeResponseStoreSeedEntries([
        {
          key: "k",
          value: {
            kind: "APP_PAGE",
            html: "",
            rscData,
            headers: undefined,
            postponed: undefined,
            segmentData: { "/_tree": segment },
            status: undefined,
          },
          context: {},
        },
      ]),
    )!;
    const value = entry!.value as {
      rscData: ArrayBuffer;
      segmentData: Record<string, ArrayBuffer>;
    };
    expect(new TextDecoder().decode(value.rscData)).toBe("rsc");
    expect(new TextDecoder().decode(value.segmentData["/_tree"])).toBe("segment");
    expect(decodeResponseStoreSeedEntries("not json")).toBeNull();
    expect(decodeResponseStoreSeedEntries(JSON.stringify({ entries: [{ key: "k" }] }))).toBeNull();
  });

  it("matches only the build's own, non-empty secret", () => {
    expect(responseStoreSeedSecretMatches("build-secret", "build-secret")).toBe(true);
    expect(responseStoreSeedSecretMatches("build-secreT", "build-secret")).toBe(false);
    expect(responseStoreSeedSecretMatches("build-secret-2", "build-secret")).toBe(false);
    expect(responseStoreSeedSecretMatches(null, "build-secret")).toBe(false);
    expect(responseStoreSeedSecretMatches("", "")).toBe(false);
    expect(responseStoreSeedSecretMatches("x", null)).toBe(false);
  });

  it("posts each batch to the version's seed endpoint, retrying while it isn't serving", async () => {
    const serverDir = createServerDir();
    await finalizeResponseStorePrerenderOutput({ serverDir });
    const requests: { headers: Headers; method: string; url: string }[] = [];
    const fetchImpl = vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
      requests.push({
        headers: new Headers(init?.headers),
        method: init?.method ?? "GET",
        url: input instanceof Request ? input.url : input.toString(),
      });
      // The previous version answers first.
      return requests.length === 1
        ? new Response(null, { status: 404 })
        : Response.json({ written: 1 });
    });

    const written = await uploadResponseStorePrerenderOutput(
      readResponseStorePrerenderOutput(serverDir)!,
      {
        targetUrl: "https://app.example.com/",
        headers: { "Cloudflare-Workers-Version-Overrides": 'app="v2"' },
        secret: "build-secret",
        retryDelayMs: 0,
        fetchImpl: fetchImpl as typeof fetch,
      },
    );

    expect(written).toBe(1);
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request.url).toBe(`https://app.example.com${RESPONSE_STORE_SEED_PATH}`);
      expect(request.method).toBe("POST");
      expect(request.headers.get("x-vinext-prerender-secret")).toBe("build-secret");
      expect(request.headers.get("Cloudflare-Workers-Version-Overrides")).toBe('app="v2"');
    }
  });

  it("stops at a batch the endpoint rejects", async () => {
    const serverDir = createServerDir();
    await finalizeResponseStorePrerenderOutput({ serverDir });
    const fetchImpl = vi.fn(async () => new Response(null, { status: 400 }));

    await expect(
      uploadResponseStorePrerenderOutput(readResponseStorePrerenderOutput(serverDir)!, {
        targetUrl: "https://app.example.com",
        secret: "build-secret",
        retryDelayMs: 0,
        fetchImpl: fetchImpl as typeof fetch,
      }),
    ).rejects.toThrow("could not seed 0.json (HTTP 400)");
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("seeds with the build's secret and warns instead of failing the deploy", async () => {
    const serverDir = createServerDir();
    await finalizeResponseStorePrerenderOutput({ serverDir });
    vi.spyOn(console, "log").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const upload = vi.fn(async () => 1);

    // `root` is unused when `serverDir` holds vinext-server.json.
    const seed = createResponseStoreSeeder(serverDir, serverDir, upload)!;
    await seed({ targetUrl: "https://app.example.com", headers: { a: "b" } });
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({ entries: 1 }), {
      targetUrl: "https://app.example.com",
      headers: { a: "b" },
      secret: "build-secret",
    });

    upload.mockRejectedValueOnce(new Error("HTTP 500"));
    await expect(seed({ targetUrl: "https://app.example.com" })).resolves.toBeUndefined();
    expect(warn.mock.calls.join("\n")).toContain(
      "could not seed the prerendered fallback shells into the Response Store (HTTP 500)",
    );
  });
});
