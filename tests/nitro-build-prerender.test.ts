/**
 * Build-time prerendering for an app built with vinext() + nitro()
 * (cloudflare/vinext#3431). `next build` renders static routes once, at build
 * time, and `next start` serves them from that output. Under Nitro the
 * prerender phase never ran, so every route rendered on its first request.
 *
 * The build runs through the CLI: the build lifecycle, prerendering included,
 * only runs for a `vite build` invocation.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve(import.meta.dirname, "../packages/vinext/dist/cli.js");
const NITRO_NODE_MODULES = path.resolve(
  import.meta.dirname,
  "../examples/app-router-nitro/node_modules",
);

const VITE_CONFIG = `import { defineConfig } from "vite";
import vinext from "vinext";
import { nitro } from "nitro/vite";

export default defineConfig({
  plugins: [vinext({ prerender: { routes: "*" } }), nitro({ buildDir: ".nitro" })],
});
`;

async function getAvailablePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

async function waitForServer(url: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    try {
      await fetch(url);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`Timed out waiting for ${url}`);
}

type BuiltApp = {
  root: string;
  buildOutput: string;
  baseUrl: string;
  serverOutput: () => string;
  stop: () => Promise<void>;
};

async function buildAndStart(prefix: string, files: Record<string, string>): Promise<BuiltApp> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const nodeModules = path.join(root, "node_modules");
  await fs.mkdir(nodeModules, { recursive: true });
  for (const entry of await fs.readdir(NITRO_NODE_MODULES)) {
    if (entry.startsWith(".")) continue;
    await fs.symlink(path.join(NITRO_NODE_MODULES, entry), path.join(nodeModules, entry), "junction");
  }
  const allFiles: Record<string, string> = {
    "package.json": JSON.stringify({ private: true, type: "module" }),
    "vite.config.mjs": VITE_CONFIG,
    ...files,
  };
  for (const [file, content] of Object.entries(allFiles)) {
    await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await fs.writeFile(path.join(root, file), content);
  }

  const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, "build"], {
    cwd: root,
    env: { ...process.env, NODE_ENV: "production", NO_COLOR: "1" },
    timeout: 180_000,
    maxBuffer: 16 * 1024 * 1024,
  });

  const port = await getAvailablePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  let output = "";
  const server: ChildProcess = spawn(
    process.execPath,
    [path.join(root, ".output/server/index.mjs")],
    {
      cwd: root,
      env: { ...process.env, HOST: "127.0.0.1", PORT: String(port), NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  server.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  server.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  await waitForServer(`${baseUrl}/__vinext_nitro_prerender_probe`);

  return {
    root,
    buildOutput: stdout + stderr,
    baseUrl,
    serverOutput: () => output,
    async stop() {
      if (server.exitCode === null && server.signalCode === null) {
        const exited = new Promise<void>((resolve) => server.once("exit", () => resolve()));
        server.kill("SIGTERM");
        await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3_000))]);
      }
      await fs.rm(root, { recursive: true, force: true });
    },
  };
}

async function readShippedManifest(root: string): Promise<{ routes: { route: string }[] }> {
  return JSON.parse(
    await fs.readFile(
      path.join(root, ".output/server/vinext-prerender/vinext-prerender.json"),
      "utf8",
    ),
  ) as { routes: { route: string }[] };
}

// Ported from Next.js: test/e2e/revalidate-reason (the build half; the
// on-demand and stale halves need a revalidation round trip Nitro's test
// harness doesn't have yet).
// https://github.com/vercel/next.js/blob/canary/test/e2e/revalidate-reason/revalidate-reason.test.ts
describe("Pages Router on Nitro: build-time prerender", () => {
  let app: BuiltApp | undefined;

  beforeAll(async () => {
    const page = (file: string, revalidate?: number) => `export async function getStaticProps({ revalidateReason }) {
  console.log("revalidate-reason/pages/${file} revalidateReason:", revalidateReason);
  return { props: { reason: revalidateReason }${revalidate ? `, revalidate: ${revalidate}` : ""} };
}

export default function Page({ reason }) {
  return <p id="reason">revalidate reason: {reason}</p>;
}
`;
    app = await buildAndStart("vinext-nitro-prerender-pages-", {
      "pages/index.jsx": page("index.tsx"),
      "pages/stale.jsx": page("stale.tsx", 5),
    });
  }, 240_000);

  afterAll(async () => {
    await app?.stop();
  });

  it("runs getStaticProps at build time", () => {
    expect(app!.buildOutput).toContain("revalidate-reason/pages/index.tsx revalidateReason: build");
    expect(app!.buildOutput).toContain("revalidate-reason/pages/stale.tsx revalidateReason: build");
  });

  it("ships the prerendered routes with the server output", async () => {
    const manifest = await readShippedManifest(app!.root);
    expect(manifest.routes.map((route) => route.route)).toEqual(
      expect.arrayContaining(["/", "/stale"]),
    );
  });

  it("serves the build's render instead of rendering on the first request", async () => {
    const response = await fetch(`${app!.baseUrl}/`);
    expect(response.status, app!.serverOutput()).toBe(200);
    expect(await response.text()).toMatch(/revalidate reason: (?:<!-- -->)?build/);
    expect(app!.serverOutput()).not.toContain("revalidateReason:");

    const stale = await fetch(`${app!.baseUrl}/stale`);
    expect(await stale.text()).toMatch(/revalidate reason: (?:<!-- -->)?build/);
  });
});

describe("App Router on Nitro: build-time prerender", () => {
  let app: BuiltApp | undefined;

  beforeAll(async () => {
    app = await buildAndStart("vinext-nitro-prerender-app-", {
      "app/layout.jsx": `export default function RootLayout({ children }) {
  return <html><body>{children}</body></html>;
}
`,
      // NEXT_PHASE is phase-production-build while Next statically generates a
      // page and phase-production-server when the server renders it.
      "app/page.jsx": `export default function Page() {
  return <p id="phase">rendered in {process.env.NEXT_PHASE}</p>;
}
`,
      // `next build` stores a force-static Route Handler's response
      // (export/routes/app-route.ts), and `next start` serves it from there.
      "app/api/static/route.js": `export const dynamic = "force-static";

export function GET() {
  return Response.json({ phase: process.env.NEXT_PHASE });
}
`,
    });
  }, 240_000);

  afterAll(async () => {
    await app?.stop();
  });

  it("ships the prerendered routes with the server output", async () => {
    const manifest = await readShippedManifest(app!.root);
    expect(manifest.routes.map((route) => route.route)).toContain("/");
    expect(manifest.routes.map((route) => route.route)).toContain("/api/static");
    await expect(
      fs.access(
        path.join(app!.root, ".output/server/vinext-prerender/prerendered-routes/api/static.route"),
      ),
    ).resolves.toBeUndefined();
  });

  it("serves the build's response of a static Route Handler as a cache HIT", async () => {
    const response = await fetch(`${app!.baseUrl}/api/static`);
    expect(response.status, app!.serverOutput()).toBe(200);
    expect(response.headers.get("x-nextjs-cache")).toBe("HIT");
    expect(await response.json()).toEqual({ phase: "phase-production-build" });
  });

  it("serves the build's render of a static page", async () => {
    const response = await fetch(`${app!.baseUrl}/`);
    expect(response.status, app!.serverOutput()).toBe(200);
    expect(await response.text()).toMatch(/rendered in (?:<!-- -->)?phase-production-build/);
  });
});
