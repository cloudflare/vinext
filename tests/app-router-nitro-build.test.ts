import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createBuilder, type Plugin } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";

// An App Router app built with vinext() + nitro() and run from
// .output/server/index.mjs, for the Nitro-only output paths.

const NITRO_NODE_MODULES = path.resolve(
  import.meta.dirname,
  "../examples/app-router-nitro/node_modules",
);

// 1x1 transparent PNG.
const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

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

describe("App Router on Nitro", () => {
  let root = "";
  let server: ChildProcess | undefined;
  let serverErrors = "";
  let baseUrl = "";

  beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-app-nitro-build-"));
    const nodeModules = path.join(root, "node_modules");
    await fs.mkdir(nodeModules, { recursive: true });
    for (const entry of await fs.readdir(NITRO_NODE_MODULES)) {
      if (entry.startsWith(".")) continue;
      await fs.symlink(
        path.join(NITRO_NODE_MODULES, entry),
        path.join(nodeModules, entry),
        "junction",
      );
    }
    const files: Record<string, string | Buffer> = {
      "package.json": JSON.stringify({ type: "module" }),
      "next.config.mjs": "export default { experimental: { inlineCss: true } };\n",
      "app/global.css": ".inline-css-build-marker { color: rgb(1, 2, 3); }\n",
      "app/layout.tsx": `import "./global.css";
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
      "app/page.tsx": `import { esmValue } from "esm-package";
export default function Page() {
  return <p className="inline-css-build-marker">home {esmValue}</p>;
}
`,
      "app/api/og/route.tsx": `import { ImageResponse } from "next/og";
export async function GET() {
  return new ImageResponse(<div style={{ display: "flex" }}>hello</div>, { width: 600, height: 400 });
}
`,
      "public/pixel.png": PIXEL_PNG,
      // Ported from Next.js: test/e2e/esm-externals. The package guards an
      // import that resolves nowhere; Next.js leaves the package external.
      "node_modules/esm-package/package.json": JSON.stringify({
        name: "esm-package",
        version: "1.0.0",
        type: "module",
        exports: "./index.js",
      }),
      "node_modules/esm-package/index.js": `if (Math.random() < 0) import("fail");
export const esmValue = "from-esm-package";
`,
    };
    for (const [file, content] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), content);
    }

    const nitroModule = (await import(
      pathToFileURL(path.join(nodeModules, "nitro/dist/vite.mjs")).href
    )) as { nitro(config?: Record<string, unknown>): Plugin[] };
    const builder = await createBuilder({
      root,
      configFile: false,
      logLevel: "silent",
      plugins: [
        vinext({ appDir: root }),
        nitroModule.nitro({ buildDir: path.join(root, ".nitro") }),
      ],
    });
    await builder.buildApp();

    const port = await getAvailablePort();
    baseUrl = `http://127.0.0.1:${port}`;
    server = spawn(process.execPath, [path.join(root, ".output/server/index.mjs")], {
      cwd: root,
      env: { ...process.env, HOST: "127.0.0.1", PORT: String(port) },
      stdio: ["ignore", "ignore", "pipe"],
    });
    server.stderr?.on("data", (chunk: Buffer) => {
      serverErrors += chunk.toString();
    });
    await waitForServer(`${baseUrl}/pixel.png`);
  }, 240_000);

  afterAll(async () => {
    if (server && server.exitCode === null) {
      const exited = new Promise<void>((resolve) => server!.once("exit", () => resolve()));
      server.kill("SIGTERM");
      await Promise.race([exited, new Promise<void>((resolve) => setTimeout(resolve, 3_000))]);
    }
    if (root) await fs.rm(root, { recursive: true, force: true });
  });

  // cloudflare/vinext#3439. The build itself failed before.
  it("leaves an unresolvable import inside a dependency external", async () => {
    const response = await fetch(`${baseUrl}/`);
    expect(response.status, serverErrors).toBe(200);
    expect(await response.text()).toContain("from-esm-package");
  });

  // cloudflare/vinext#3762; the test is adapted from community PR #3763.
  // Nitro writes the RSC entry under its build directory, not dist/server.
  it("inlines App Router stylesheets", async () => {
    const html = await (await fetch(`${baseUrl}/`)).text();
    expect(html).toMatch(/<style[^>]*>[^<]*\.inline-css-build-marker/);
    expect(html).not.toMatch(/<link[^>]+rel="stylesheet"/);
  });

  // cloudflare/vinext#3740. The endpoint redirected to the source.
  // Ported in part from Next.js: test/e2e/og-api/index.test.ts
  it("answers /_next/image with the image instead of a redirect", async () => {
    const response = await fetch(`${baseUrl}/_next/image?url=%2Fpixel.png&w=64&q=75`, {
      redirect: "manual",
    });
    expect(response.status, serverErrors).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(response.headers.get("cache-control")).toContain("max-age=");
    expect(
      Buffer.from(await response.arrayBuffer())
        .subarray(1, 4)
        .toString(),
    ).toBe("PNG");
  });

  // cloudflare/vinext#3691. hb.wasm stayed behind in Nitro's build directory.
  // Ported in part from Next.js: test/e2e/og-api/index.test.ts
  it("renders next/og ImageResponse", async () => {
    const response = await fetch(`${baseUrl}/api/og`);
    expect(response.status, serverErrors).toBe(200);
    expect(response.headers.get("content-type")).toBe("image/png");
    expect(
      Buffer.from(await response.arrayBuffer())
        .subarray(1, 4)
        .toString(),
    ).toBe("PNG");
  });

  // cloudflare/vinext#3478. The RSC and SSR services were split: their lazy
  // chunks imported shared code back from the service's index.js. Nitro
  // bundles the services again, and when that bundle split, rolldown put the
  // entry module in a shared chunk and exported its namespace
  // (`rsc_exports`, `ssr_exports`) without declaring it.
  it("builds each Nitro service as one chunk, with no namespace exported undeclared", async () => {
    const listFiles = async (dir: string): Promise<string[]> =>
      (await fs.readdir(dir, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile())
        .map((entry) => path.join(entry.parentPath, entry.name));
    const importSpecifier = /(?:\bfrom\s*|\bimport\s*\(?\s*)["']([^"']+)["']/g;

    for (const service of ["rsc", "ssr"]) {
      const serviceDir = path.join(root, ".nitro/vite/services", service);
      const serviceEntry = path.join(serviceDir, "index.js");
      await expect(fs.stat(serviceEntry)).resolves.toBeTruthy();
      for (const file of await listFiles(serviceDir)) {
        if (file === serviceEntry || !/\.[cm]?js$/.test(file)) continue;
        const code = await fs.readFile(file, "utf8");
        for (const [, specifier] of code.matchAll(importSpecifier)) {
          if (!specifier.startsWith(".")) continue;
          expect(path.resolve(path.dirname(file), specifier), file).not.toBe(serviceEntry);
        }
      }
    }

    // The check from the issue: every `*_exports` a chunk exports is declared
    // in that chunk.
    for (const file of await listFiles(path.join(root, ".output/server"))) {
      if (!file.endsWith(".mjs")) continue;
      const code = await fs.readFile(file, "utf8");
      for (const clause of code.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
        for (const binding of clause[1].split(",")) {
          const local = binding.trim().split(/\s+as\s+/)[0];
          if (!/^(?:rsc|ssr)_exports$/.test(local)) continue;
          expect(
            code,
            `${path.relative(root, file)} exports ${local} without declaring it`,
          ).toMatch(
            new RegExp(`(?:\\b(?:const|let|var|function|class)\\s+|import\\s*\\*\\s*as\\s+)${local}\\b`),
          );
        }
      }
    }
  });
});
