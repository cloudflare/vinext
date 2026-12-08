/**
 * cloudflare/vinext#1219: under `@cloudflare/vite-plugin` in dev, a Server
 * Component rendered a tsc-compiled `"use client"` CommonJS module from a
 * dependency as `undefined` ("Element type is invalid"), the shape of
 * `@next/third-parties/google`'s `GoogleAnalytics`: `"use strict";` before
 * `'use client';`, and `next/script` through `__importDefault(require(...))`.
 * The same module rendered in Node dev. The RSC environment runs in workerd
 * there, and the module still has to become a client reference
 * (see plugins/cjs-use-client.ts, cloudflare/vinext#237).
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

// @next/third-parties/dist/google/ga.js, trimmed; tsc puts "use strict" first.
const PROJECT_FILES: Record<string, string> = {
  "node_modules/third-parties-cjs/package.json": JSON.stringify({
    name: "third-parties-cjs",
    main: "dist/index.js",
    peerDependencies: { next: "*", react: "*" },
  }),
  "node_modules/third-parties-cjs/dist/index.js": `"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.GoogleAnalytics = void 0;
var ga_1 = require("./ga");
Object.defineProperty(exports, "GoogleAnalytics", { enumerable: true, get: function () { return ga_1.GoogleAnalytics; } });
`,
  "node_modules/third-parties-cjs/dist/ga.js": `"use strict";
'use client';
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.GoogleAnalytics = GoogleAnalytics;
const jsx_runtime_1 = require("react/jsx-runtime");
const react_1 = require("react");
const script_1 = __importDefault(require("next/script"));
function GoogleAnalytics(props) {
    const [label] = (0, react_1.useState)("analytics-client");
    return (0, jsx_runtime_1.jsxs)(jsx_runtime_1.Fragment, { children: [(0, jsx_runtime_1.jsx)(script_1.default, { id: "_next-ga", src: "https://www.googletagmanager.com/gtag/js?id=" + props.gaId }), (0, jsx_runtime_1.jsx)("p", { id: "ga", children: label })] });
}
`,
  "package.json": JSON.stringify({
    name: "cjs-use-client-cloudflare",
    type: "module",
    dependencies: { react: "*", "third-parties-cjs": "*" },
  }),
  "wrangler.jsonc": JSON.stringify({
    name: "cjs-use-client-cloudflare",
    compatibility_date: "2026-02-12",
    compatibility_flags: ["nodejs_compat"],
    main: "worker/index.ts",
    assets: { not_found_handling: "none", binding: "ASSETS" },
  }),
  "worker/index.ts": `import handler from "vinext/server/fetch-handler";\nexport default handler;\n`,
  "app/layout.tsx": `import { GoogleAnalytics } from "third-parties-cjs";
export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}<GoogleAnalytics gaId="G-TEST" /></body></html>;
}`,
  "app/page.tsx": "export default function Page() { return <p>page</p>; }",
};

/** Links each package of the Cloudflare fixture, then the workspace, into a new project. */
function createProject(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-cjs-use-client-cf-"));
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

describe('"use client" CommonJS dependency under @cloudflare/vite-plugin (#1219)', () => {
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
        vinext({ appDir: root }),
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

  it("renders the module as a client component", async () => {
    const response = await fetch(`${baseUrl}/`);
    const html = await response.text();
    expect(response.status).toBe(200);
    expect(html).toContain('<p id="ga">analytics-client</p>');
    expect(html).toContain("googletagmanager.com/gtag/js?id=G-TEST");
  }, 60_000);
});
