/**
 * cloudflare/vinext#3184: an App Router project under `src/app`, run with
 * `@cloudflare/vite-plugin`, answered every route with an empty 404 in dev,
 * while `vinext build` + `vinext start` served the same route graph. The
 * report reproduced it with `vinext({ appDir: "src" })` and with the default
 * detection, which falls back to `src/app` when the root has no `app/`.
 *
 * Next.js resolves `src/app` the same way (lib/find-pages-dir.ts: the root
 * `app/` first, then `src/app`), and looks for the middleware beside it, in
 * `src/` (build/entries.ts uses the same root as the app directory).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createServer, type Plugin, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { sourceVinextWorkerDeps } from "./helpers.js";

const CLOUDFLARE_NODE_MODULES = path.resolve(
  import.meta.dirname,
  "./fixtures/cf-app-basic/node_modules",
);
const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");

const PROJECT_FILES: Record<string, string> = {
  "package.json": JSON.stringify({
    name: "app-src-dir-cloudflare",
    type: "module",
    dependencies: { react: "*" },
  }),
  "wrangler.jsonc": JSON.stringify({
    name: "app-src-dir-cloudflare",
    compatibility_date: "2026-02-12",
    compatibility_flags: ["nodejs_compat"],
    main: "worker/index.ts",
    assets: { not_found_handling: "none", binding: "ASSETS" },
  }),
  "worker/index.ts": `import handler from "vinext/server/fetch-handler";\nexport default handler;\n`,
  "src/app/layout.tsx": `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}`,
  "src/app/page.tsx": `export default function Page() { return <p id="home">home</p>; }`,
  "src/app/login/page.tsx": `export default function Page() { return <p id="login">login</p>; }`,
  "src/app/api/ping/route.ts": `export function GET() { return Response.json({ pong: true }); }`,
  "src/middleware.ts": `import { NextResponse } from "next/server";
export function middleware() {
  const response = NextResponse.next();
  response.headers.set("x-src-middleware", "1");
  return response;
}`,
};

/** Links each package of the Cloudflare fixture, then the workspace, into a new project. */
function createProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-app-src-dir-cf-"));
  const nodeModules = path.join(root, "node_modules");
  const linked = new Set<string>();
  const link = (source: string, name: string) => {
    if (linked.has(name)) return;
    linked.add(name);
    fs.mkdirSync(path.dirname(path.join(nodeModules, name)), { recursive: true });
    fs.symlinkSync(fs.realpathSync(source), path.join(nodeModules, name));
  };
  for (const base of [CLOUDFLARE_NODE_MODULES, ROOT_NODE_MODULES]) {
    for (const entry of fs.readdirSync(base)) {
      if (entry.startsWith(".")) continue;
      if (!entry.startsWith("@")) {
        link(path.join(base, entry), entry);
        continue;
      }
      for (const scoped of fs.readdirSync(path.join(base, entry))) {
        link(path.join(base, entry, scoped), `${entry}/${scoped}`);
      }
    }
  }
  for (const [file, code] of Object.entries(PROJECT_FILES)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), code);
  }
  return root;
}

describe.each([
  ["vinext({ appDir: \"src\" })", "src"],
  ["detected src/app", undefined],
] as const)("App Router under src/ in Cloudflare dev with %s (#3184)", (_label, appDir) => {
  let root: string;
  let server: ViteDevServer | undefined;
  let baseUrl: string;
  let previousCwd: string;

  beforeAll(async () => {
    root = createProject();
    // plugin-rsc finds the packages to keep out of dependency optimization
    // from the project at process.cwd(), as `vinext dev` runs.
    previousCwd = process.cwd();
    process.chdir(root);
    const { cloudflare } = (await import(
      pathToFileURL(path.join(root, "node_modules/@cloudflare/vite-plugin/dist/index.mjs")).href
    )) as {
      cloudflare: (options?: {
        inspectorPort?: false;
        viteEnvironment?: { name: string; childEnvironments?: string[] };
      }) => Plugin;
    };
    server = await createServer({
      root,
      configFile: false,
      plugins: [
        // A relative appDir resolves against the Vite root, as in the report.
        vinext(appDir === undefined ? {} : { appDir }),
        cloudflare({
          inspectorPort: false,
          viteEnvironment: { name: "rsc", childEnvironments: ["ssr"] },
        }),
        sourceVinextWorkerDeps(),
      ],
      server: { host: "127.0.0.1", port: 0 },
      logLevel: "silent",
    });
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === "string") {
      throw new Error("Cloudflare development server did not bind to a TCP port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;
  }, 120_000);

  afterAll(async () => {
    await server?.close();
    process.chdir(previousCwd);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("serves pages, route handlers and the src/ middleware", async () => {
    const home = await fetch(`${baseUrl}/`);
    expect(home.status).toBe(200);
    await expect(home.text()).resolves.toContain('<p id="home">home</p>');
    expect(home.headers.get("x-src-middleware")).toBe("1");

    const login = await fetch(`${baseUrl}/login`);
    expect(login.status).toBe(200);
    await expect(login.text()).resolves.toContain('<p id="login">login</p>');

    const ping = await fetch(`${baseUrl}/api/ping`);
    expect(ping.status).toBe(200);
    await expect(ping.json()).resolves.toEqual({ pong: true });

    // A miss still renders the App Router not-found page, not an empty body.
    const missing = await fetch(`${baseUrl}/missing`);
    expect(missing.status).toBe(404);
    await expect(missing.text()).resolves.toContain("<html");
  }, 60_000);
});
