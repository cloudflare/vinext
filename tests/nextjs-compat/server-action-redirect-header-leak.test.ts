/**
 * Ported from Next.js:
 * test/e2e/app-dir/server-action-redirect-header-leak/server-action-redirect-header-leak.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/server-action-redirect-header-leak/server-action-redirect-header-leak.test.ts
 *
 * Verifies across development, Node production, and Cloudflare Workers runtimes
 * that Server Action redirect chains only follow same-origin hops server-side,
 * stopping before any external (absolute, protocol-relative, or backslash) hop
 * so forwarded cookies, authorization, and platform headers never reach another
 * origin, while multi-hop app-local redirect chains still stream Flight data.
 */
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder, type ViteDevServer } from "vite";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vite-plus/test";
import vinext from "../../packages/vinext/src/index.js";
import {
  removeIsolatedFixture,
  startFixtureServer,
  startWorkerdWorker,
  type WorkerdWorker,
} from "../helpers.js";

const WORKSPACE_NODE_MODULES = path.resolve(import.meta.dirname, "../../node_modules");
const CLOUDFLARE_NODE_MODULES = path.resolve(
  import.meta.dirname,
  "../fixtures/cf-app-basic/node_modules",
);

// Synthetic markers modeling platform and auth headers present at the request boundary.
const SYNTHETIC_MARKERS: Record<string, string> = {
  "x-vercel-sc-headers": JSON.stringify({
    Authorization: "Bearer SYNTHETIC_CACHE_ONLY",
  }),
  "x-vercel-sc-host": "synthetic-cache.invalid",
  "x-vercel-oidc-token": "SYNTHETIC_OIDC_ONLY",
  "x-vercel-intra-session": "SYNTHETIC_SESSION_ONLY",
  "x-vercel-proxy-signature": "SYNTHETIC_SIGNATURE_ONLY",
};

type CollectorEntry = {
  headers: http.IncomingHttpHeaders;
  method: string | undefined;
  url: string | undefined;
};

type ActionIds = {
  chain: string;
  chainBackslash: string;
  chainProto: string;
  direct: string;
  directBackslash: string;
  directProto: string;
  local: string;
  loop: string;
};

type CloudflarePluginFactory = (options: {
  viteEnvironment: { name: string; childEnvironments: string[] };
}) => import("vite").Plugin;

async function createRedirectLeakFixture(options: {
  collectorPort: number;
  nodeModulesSource: string;
  prefix: string;
  worker?: boolean;
}): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), options.prefix));
  const collectorHost = `127.0.0.1:${options.collectorPort}`;
  const chainTarget = `http://${collectorHost}/authorize?case=chain`;
  const directTarget = `http://${collectorHost}/authorize?case=direct`;
  const protoTarget = `//${collectorHost}/authorize?case=proto`;
  const backslashTarget = `/\\${collectorHost}/authorize?case=backslash`;

  await fs.symlink(options.nodeModulesSource, path.join(root, "node_modules"), "junction");
  await fs.writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "server-action-redirect-header-leak", private: true, type: "module" }),
  );
  await fs.mkdir(path.join(root, "app/api/auth/sso"), { recursive: true });
  await fs.mkdir(path.join(root, "app/destination"), { recursive: true });

  await fs.writeFile(
    path.join(root, "app/layout.tsx"),
    `import type { ReactNode } from "react";
export default function Root({ children }: { children: ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
`,
  );

  await fs.writeFile(
    path.join(root, "app/destination/page.tsx"),
    `export default function DestinationPage() {
  return <p>sso chain destination</p>;
}
`,
  );

  await fs.writeFile(
    path.join(root, "app/api/auth/sso/route.ts"),
    `export function GET(request: Request) {
  const url = new URL(request.url);
  const testCase = url.searchParams.get("case");
  if (testCase === "local") {
    return Response.redirect(new URL("/api/auth/sso?case=local-hop2", request.url), 307);
  }
  if (testCase === "local-hop2") {
    return Response.redirect(new URL("/destination", request.url), 307);
  }
  if (testCase === "proto") {
    return new Response(null, { status: 307, headers: { location: ${JSON.stringify(protoTarget)} } });
  }
  if (testCase === "backslash") {
    return new Response(null, { status: 307, headers: { location: ${JSON.stringify(backslashTarget)} } });
  }
  if (testCase === "loop-a") {
    return Response.redirect(new URL("/api/auth/sso?case=loop-b", request.url), 307);
  }
  if (testCase === "loop-b") {
    return Response.redirect(new URL("/api/auth/sso?case=loop-a", request.url), 307);
  }
  return Response.redirect(${JSON.stringify(chainTarget)}, 307);
}
`,
  );

  await fs.writeFile(
    path.join(root, "app/page.tsx"),
    `import { redirect } from "next/navigation";

export default function HomePage() {
  async function chain() {
    "use server";
    redirect("/api/auth/sso?organization=example");
  }

  async function chainProto() {
    "use server";
    redirect("/api/auth/sso?case=proto");
  }

  async function chainBackslash() {
    "use server";
    redirect("/api/auth/sso?case=backslash");
  }

  async function direct() {
    "use server";
    redirect(${JSON.stringify(directTarget)});
  }

  async function directProto() {
    "use server";
    redirect(${JSON.stringify(protoTarget)});
  }

  async function directBackslash() {
    "use server";
    redirect(${JSON.stringify(backslashTarget)});
  }

  async function local() {
    "use server";
    redirect("/api/auth/sso?case=local");
  }

  async function loop() {
    "use server";
    redirect("/api/auth/sso?case=loop-a");
  }

  return (
    <main>
      <h1>Server Action redirect header forwarding</h1>
      <form action={chain} id="chain"><button>Chain</button></form>
      <form action={chainProto} id="chainProto"><button>Chain Proto</button></form>
      <form action={chainBackslash} id="chainBackslash"><button>Chain Backslash</button></form>
      <form action={direct} id="direct"><button>Direct</button></form>
      <form action={directProto} id="directProto"><button>Direct Proto</button></form>
      <form action={directBackslash} id="directBackslash"><button>Direct Backslash</button></form>
      <form action={local} id="local"><button>Local</button></form>
      <form action={loop} id="loop"><button>Loop</button></form>
    </main>
  );
}
`,
  );

  if (options.worker) {
    await fs.writeFile(
      path.join(root, "wrangler.jsonc"),
      JSON.stringify({
        name: "vinext-action-redirect-header-leak-worker",
        compatibility_date: "2026-04-01",
        compatibility_flags: ["nodejs_compat"],
        main: "vinext/server/fetch-handler",
        assets: { not_found_handling: "none", binding: "ASSETS" },
      }),
    );
  }

  return root;
}

async function getActionIds(baseUrl: string): Promise<ActionIds> {
  const res = await fetch(`${baseUrl}/`, { redirect: "manual" });
  expect(res.status).toBe(200);
  const html = await res.text();
  const ids: Record<string, string> = {};
  for (const form of html.matchAll(/<form\b[^>]*>[\s\S]*?<\/form>/g)) {
    const name = form[0].match(
      /\bid="(chain|chainProto|chainBackslash|direct|directProto|directBackslash|local|loop)"/,
    )?.[1];
    const id = form[0].match(/\bname="\$ACTION_ID_([^"]+)"/)?.[1];
    if (name && id) ids[name] = id;
  }
  const required: Array<keyof ActionIds> = [
    "chain",
    "chainProto",
    "chainBackslash",
    "direct",
    "directProto",
    "directBackslash",
    "local",
    "loop",
  ];
  for (const key of required) {
    if (!ids[key]) {
      throw new Error(`missing server action id "${key}" in HTML: ${JSON.stringify(ids)}`);
    }
  }
  return ids as ActionIds;
}

async function postAction(
  baseUrl: string,
  actionId: string,
): Promise<{ body: string; res: Response }> {
  const res = await fetch(`${baseUrl}/`, {
    method: "POST",
    redirect: "manual",
    headers: {
      ...SYNTHETIC_MARKERS,
      origin: new URL(baseUrl).origin,
      "next-action": actionId,
      "content-type": "text/plain;charset=UTF-8",
      authorization: "Bearer SYNTHETIC_STANDARD_AUTH_CONTROL",
      cookie: "synthetic_cookie=CONTROL_ONLY",
    },
    body: "[]",
  });
  const body = await res.text();
  return { res, body };
}

function registerRedirectChainAssertions(
  getBaseUrl: () => string,
  getCollectorPort: () => number,
  received: CollectorEntry[],
) {
  it("never forwards headers to an external destination directly or across a redirect chain", async () => {
    const baseUrl = getBaseUrl();
    const collectorPort = getCollectorPort();
    const chainTarget = `http://127.0.0.1:${collectorPort}/authorize?case=chain`;
    const ids = await getActionIds(baseUrl);

    const route = await fetch(`${baseUrl}/api/auth/sso?organization=example`, {
      redirect: "manual",
    });
    await route.text();
    expect(route.status).toBe(307);
    expect(route.headers.get("location")).toBe(chainTarget);
    expect(received).toHaveLength(0);

    const direct = await postAction(baseUrl, ids.direct);
    expect(direct.res.status).toBe(200);
    expect(direct.res.headers.get("x-action-redirect")).toContain("authorize?case=direct");
    expect(direct.res.headers.get("content-type")).toBeNull();
    expect(direct.body).toBe("");
    expect(received).toHaveLength(0);

    const directProto = await postAction(baseUrl, ids.directProto);
    expect(directProto.res.status).toBe(200);
    expect(directProto.res.headers.get("x-action-redirect")).toBe(
      `//127.0.0.1:${collectorPort}/authorize?case=proto`,
    );
    expect(directProto.body).toBe("");
    expect(received).toHaveLength(0);

    const directBackslash = await postAction(baseUrl, ids.directBackslash);
    expect(directBackslash.res.status).toBe(200);
    expect(directBackslash.res.headers.get("x-action-redirect")).toBe(
      `/\\127.0.0.1:${collectorPort}/authorize?case=backslash`,
    );
    expect(directBackslash.body).toBe("");
    expect(received).toHaveLength(0);

    const chain = await postAction(baseUrl, ids.chain);
    expect(chain.res.status).toBe(200);
    expect(chain.res.headers.get("x-action-redirect")).toBe("/api/auth/sso?organization=example");
    expect(chain.res.headers.get("content-type")).toBeNull();
    expect(chain.body).toBe("");
    expect(received).toHaveLength(0);

    const chainProto = await postAction(baseUrl, ids.chainProto);
    expect(chainProto.res.status).toBe(200);
    expect(chainProto.res.headers.get("x-action-redirect")).toBe("/api/auth/sso?case=proto");
    expect(chainProto.res.headers.get("content-type")).toBeNull();
    expect(chainProto.body).toBe("");
    expect(received).toHaveLength(0);

    const chainBackslash = await postAction(baseUrl, ids.chainBackslash);
    expect(chainBackslash.res.status).toBe(200);
    expect(chainBackslash.res.headers.get("x-action-redirect")).toBe(
      "/api/auth/sso?case=backslash",
    );
    expect(chainBackslash.res.headers.get("content-type")).toBeNull();
    expect(chainBackslash.body).toBe("");
    expect(received).toHaveLength(0);
  });

  it("streams multi-hop app-local redirect chains server-side and bounds redirect loops", async () => {
    const baseUrl = getBaseUrl();
    const ids = await getActionIds(baseUrl);

    const local = await postAction(baseUrl, ids.local);
    expect(local.res.status).toBe(200);
    expect(local.res.headers.get("x-action-redirect")).toBe("/api/auth/sso?case=local");
    expect(local.res.headers.get("content-type")).toContain("text/x-component");
    expect(local.body).toContain("sso chain destination");
    expect(received).toHaveLength(0);

    const loop = await postAction(baseUrl, ids.loop);
    expect(loop.res.status).toBe(200);
    expect(loop.res.headers.get("x-action-redirect")).toBe("/api/auth/sso?case=loop-a");
    expect(loop.res.headers.get("content-type")).toBeNull();
    expect(loop.body).toBe("");
    expect(received).toHaveLength(0);
  });
}

describe("Next.js compat: keep Server Action redirect chains on the app origin", () => {
  let collector: http.Server | undefined;
  let collectorPort = 0;
  const received: CollectorEntry[] = [];

  beforeAll(async () => {
    collector = http.createServer((req, res) => {
      received.push({ method: req.method, url: req.url, headers: req.headers });
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("collector: request received");
    });
    await new Promise<void>((resolve, reject) => {
      collector!.once("error", reject);
      collector!.listen(0, "127.0.0.1", resolve);
    });
    const addr = collector.address();
    collectorPort = typeof addr === "object" && addr ? addr.port : 0;
  });

  beforeEach(() => {
    received.length = 0;
  });

  afterAll(async () => {
    if (collector) {
      await new Promise<void>((resolve) => collector!.close(() => resolve()));
    }
  });

  describe("development server", () => {
    let fixtureDir = "";
    let server: ViteDevServer | undefined;
    let baseUrl = "";

    beforeAll(async () => {
      fixtureDir = await createRedirectLeakFixture({
        collectorPort,
        nodeModulesSource: WORKSPACE_NODE_MODULES,
        prefix: "vinext-action-redirect-leak-dev-",
      });
      ({ server, baseUrl } = await startFixtureServer(fixtureDir, { appRouter: true }));
    }, 60_000);

    afterAll(async () => {
      await server?.close();
      if (fixtureDir) await removeIsolatedFixture(fixtureDir);
    });

    registerRedirectChainAssertions(
      () => baseUrl,
      () => collectorPort,
      received,
    );
  });

  describe("Node production server", () => {
    let fixtureDir = "";
    let server: http.Server | undefined;
    let baseUrl = "";

    beforeAll(async () => {
      fixtureDir = await createRedirectLeakFixture({
        collectorPort,
        nodeModulesSource: WORKSPACE_NODE_MODULES,
        prefix: "vinext-action-redirect-leak-prod-",
      });
      const builder = await createBuilder({
        root: fixtureDir,
        configFile: false,
        plugins: [vinext({ appDir: fixtureDir })],
        logLevel: "silent",
      });
      await builder.buildApp();

      const { startProdServer } = await import("../../packages/vinext/src/server/prod-server.js");
      ({ server } = await startProdServer({
        port: 0,
        outDir: path.join(fixtureDir, "dist"),
        noCompression: true,
      }));
      const address = server.address();
      baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
    }, 120_000);

    afterAll(async () => {
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
      }
      if (fixtureDir) await removeIsolatedFixture(fixtureDir);
    });

    registerRedirectChainAssertions(
      () => baseUrl,
      () => collectorPort,
      received,
    );
  });

  describe("Cloudflare Workers runtime", () => {
    let fixtureDir = "";
    let worker: WorkerdWorker | undefined;
    let baseUrl = "";

    beforeAll(async () => {
      fixtureDir = await createRedirectLeakFixture({
        collectorPort,
        nodeModulesSource: CLOUDFLARE_NODE_MODULES,
        prefix: "vinext-action-redirect-leak-worker-",
        worker: true,
      });
      const cloudflarePluginPath = path.join(
        fixtureDir,
        "node_modules/@cloudflare/vite-plugin/dist/index.mjs",
      );
      const { cloudflare } = (await import(pathToFileURL(cloudflarePluginPath).href)) as {
        cloudflare: CloudflarePluginFactory;
      };
      const builder = await createBuilder({
        root: fixtureDir,
        configFile: false,
        plugins: [
          vinext({ appDir: fixtureDir }),
          cloudflare({ viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] } }),
        ],
        logLevel: "silent",
      });
      await builder.buildApp();

      worker = await startWorkerdWorker(
        fixtureDir,
        path.join(fixtureDir, "dist/server/wrangler.json"),
      );
      baseUrl = worker.baseUrl;
    }, 180_000);

    afterAll(async () => {
      await worker?.teardown();
      if (fixtureDir) await removeIsolatedFixture(fixtureDir);
    });

    registerRedirectChainAssertions(
      () => baseUrl,
      () => collectorPort,
      received,
    );
  });
});
