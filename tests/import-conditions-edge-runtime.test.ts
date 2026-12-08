/**
 * Edge-runtime code resolves package `exports` with the Edge conditions
 * (cloudflare/vinext#1356), ported from Next.js
 * `test/e2e/import-conditions`.
 *
 * Next.js resolves middleware and `runtime = "edge"` routes with
 * `edge-light` and `browser` (plus `react-server` in the server layer), and
 * Node.js routes with `node`. vinext resolved everything on a Node.js server
 * with `node`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  collectRuntimeRoots,
  readDeclaredRuntime,
} from "../packages/vinext/src/plugins/edge-runtime-conditions.js";
import { startFixtureServer } from "./helpers.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");

/** A project whose node_modules is the workspace's plus its own packages. */
function createProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinext-edge-conditions-"));
  const nodeModules = path.join(root, "node_modules");
  fs.mkdirSync(nodeModules);
  for (const entry of fs.readdirSync(ROOT_NODE_MODULES)) {
    if (entry.startsWith(".")) continue;
    if (entry.startsWith("@")) {
      fs.mkdirSync(path.join(nodeModules, entry));
      for (const scoped of fs.readdirSync(path.join(ROOT_NODE_MODULES, entry))) {
        fs.symlinkSync(
          path.join(ROOT_NODE_MODULES, entry, scoped),
          path.join(nodeModules, entry, scoped),
        );
      }
    } else {
      fs.symlinkSync(path.join(ROOT_NODE_MODULES, entry), path.join(nodeModules, entry));
    }
  }
  for (const [file, code] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), code);
  }
  return root;
}

const conditionFile = (condition: string) => `export const condition = "${condition}";\n`;

const READ_CONDITIONS = `import * as react from "library-with-exports/react";
import * as serverFavoringBrowser from "library-with-exports/server-favoring-browser";
import * as serverFavoringEdge from "library-with-exports/server-favoring-edge";
export const conditions = {
  react: react.condition,
  serverFavoringBrowser: serverFavoringBrowser.condition,
  serverFavoringEdge: serverFavoringEdge.condition,
};
`;

// Next.js test/e2e/import-conditions/library-with-exports, minus the
// `workerd.js` it names but does not ship.
const FILES: Record<string, string> = {
  "package.json": JSON.stringify({ name: "import-conditions", private: true }),
  "node_modules/library-with-exports/package.json": JSON.stringify({
    name: "library-with-exports",
    exports: {
      "./server-favoring-edge": {
        worker: "./worker.js",
        "edge-light": "./edge-light.js",
        node: "./node.js",
        browser: "./browser.js",
        default: "./default.js",
      },
      "./server-favoring-browser": {
        worker: "./worker.js",
        browser: "./browser.js",
        node: "./node.js",
        "edge-light": "./edge-light.js",
        default: "./default.js",
      },
      "./react": { "react-server": "./react-server.js", default: "./default.js" },
    },
  }),
  ...Object.fromEntries(
    ["worker", "edge-light", "node", "browser", "default", "react-server"].map((condition) => [
      `node_modules/library-with-exports/${condition}.js`,
      conditionFile(condition),
    ]),
  ),
  "middleware.ts": `import { NextResponse } from "next/server";
import { conditions } from "./lib/middleware-conditions";
export function middleware() {
  const response = NextResponse.next();
  response.headers.set("x-conditions", JSON.stringify(conditions));
  return response;
}
`,
  "lib/middleware-conditions.ts": READ_CONDITIONS,
  // Imported by an Edge route and a Node.js route: each route runtime gets its
  // own copy with its own conditions, as Next.js bundles it once per runtime
  // (cloudflare/vinext#2935).
  "lib/shared-conditions.ts": READ_CONDITIONS,
  "app/layout.tsx": `export default function Root({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}`,
  "app/edge-route/route.ts": `import { conditions } from "./conditions";
import { conditions as shared } from "../../lib/shared-conditions";
export const runtime = "edge";
export function GET() { return Response.json({ conditions, shared }); }
`,
  "app/edge-route/conditions.ts": READ_CONDITIONS,
  "app/node-route/route.ts": `import { conditions } from "./conditions";
import { conditions as shared } from "../../lib/shared-conditions";
export function GET() { return Response.json({ conditions, shared }); }
`,
  "app/node-route/conditions.ts": READ_CONDITIONS,
  "app/edge-layout/layout.tsx": `export const runtime = "edge";
export default function Layout({ children }: { children: React.ReactNode }) { return children; }`,
  "app/edge-layout/page/page.tsx": `import { conditions } from "./conditions";
export default function Page() { return <pre id="conditions">{JSON.stringify(conditions)}</pre>; }`,
  "app/edge-layout/page/conditions.ts": READ_CONDITIONS,
  "pages/api/edge-route.ts": `import { conditions } from "../../lib/pages-edge-conditions";
export const config = { runtime: "experimental-edge" };
export default function handler() { return Response.json(conditions); }
`,
  "lib/pages-edge-conditions.ts": READ_CONDITIONS,
  "pages/api/node-route.ts": `import { conditions } from "../../lib/pages-node-conditions";
export default function handler(_req: unknown, res: { json(value: unknown): void }) { res.json(conditions); }
`,
  "lib/pages-node-conditions.ts": READ_CONDITIONS,
};

const EDGE_SERVER = {
  react: "react-server",
  serverFavoringBrowser: "browser",
  serverFavoringEdge: "edge-light",
};
const EDGE_SSR = { ...EDGE_SERVER, react: "default" };
const NODE_SERVER = {
  react: "react-server",
  serverFavoringBrowser: "node",
  serverFavoringEdge: "node",
};
const NODE_SSR = { ...NODE_SERVER, react: "default" };

async function expectConditions(baseUrl: string): Promise<void> {
  const edgeRoute = await fetch(`${baseUrl}/edge-route`);
  expect(edgeRoute.status).toBe(200);
  expect(JSON.parse(edgeRoute.headers.get("x-conditions") ?? "null")).toEqual(EDGE_SERVER);
  expect(await edgeRoute.json()).toEqual({ conditions: EDGE_SERVER, shared: EDGE_SERVER });

  const nodeRoute = await fetch(`${baseUrl}/node-route`);
  expect(await nodeRoute.json()).toEqual({ conditions: NODE_SERVER, shared: NODE_SERVER });

  const page = await (await fetch(`${baseUrl}/edge-layout/page`)).text();
  const pre = /<pre id="conditions">([^<]*)<\/pre>/.exec(page)?.[1]?.replaceAll("&quot;", '"');
  expect(JSON.parse(pre ?? "null")).toEqual(EDGE_SERVER);

  expect(await (await fetch(`${baseUrl}/api/edge-route`)).json()).toEqual(EDGE_SSR);
  expect(await (await fetch(`${baseUrl}/api/node-route`)).json()).toEqual(NODE_SSR);
}

describe("runtime roots", () => {
  it("reads runtime, config.runtime and the bare export's precedence", () => {
    expect(readDeclaredRuntime(`export const runtime = "edge";`, "page.tsx", false)).toBe("edge");
    expect(
      readDeclaredRuntime(`export const config = { runtime: "experimental-edge" };`, "a.ts", true),
    ).toBe("edge");
    expect(
      readDeclaredRuntime(`export const config = { runtime: "experimental-edge" };`, "a.ts", false),
    ).toBeNull();
    expect(
      readDeclaredRuntime(
        `export const runtime = "nodejs"; export const config = { runtime: "edge" };`,
        "a.ts",
        true,
      ),
    ).toBe("nodejs");
    expect(readDeclaredRuntime(`const runtime = "edge";`, "a.ts", false)).toBeNull();
  });

  it("treats middleware as Edge, proxy as Node.js, pages under an Edge layout as Edge, and route handlers by their own runtime", () => {
    const root = createProject({
      "middleware.ts": "export function middleware() {}",
      "proxy.ts": "export function proxy() {}",
      "app/layout.tsx": "export default function L() {}",
      "app/edge/layout.tsx": `export const runtime = "edge"; export default function L() {}`,
      "app/edge/a/page.tsx": "export default function P() {}",
      "app/edge/b/page.tsx": `export const runtime = "nodejs"; export default function P() {}`,
      // A route handler never inherits a layout's runtime (#4039).
      "app/edge/c/route.ts": "export function GET() {}",
      "app/node/page.tsx": "export default function P() {}",
      "app/node/helper.tsx": "export const x = 1;",
    });
    try {
      const project = {
        root,
        appDir: path.join(root, "app"),
        pagesDir: null,
        instrumentationPath: null,
        extensionRegex: /\.(?:tsx|ts|jsx|js)$/,
      };
      const rel = (files: string[]) => files.map((file) => path.relative(root, file)).sort();
      const middleware = collectRuntimeRoots({
        ...project,
        middlewarePath: path.join(root, "middleware.ts"),
      });
      expect(rel(middleware.edge)).toEqual(["app/edge/a/page.tsx", "app/edge/layout.tsx"]);
      expect(middleware.middleware).toBe(path.join(root, "middleware.ts"));
      expect(rel(middleware.node)).toEqual([
        "app/edge/b/page.tsx",
        "app/edge/c/route.ts",
        "app/layout.tsx",
        "app/node/page.tsx",
      ]);
      const proxy = collectRuntimeRoots({
        ...project,
        middlewarePath: path.join(root, "proxy.ts"),
      });
      expect(rel(proxy.node)).toContain("proxy.ts");
      expect(proxy.middleware).toBeNull();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("package exports resolved for the Edge runtime", () => {
  const roots: string[] = [];
  afterAll(() => {
    for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
  });

  it("in dev", async () => {
    const root = createProject(FILES);
    roots.push(root);
    const { server, baseUrl } = await startFixtureServer(root);
    try {
      await expectConditions(baseUrl);

      // A Node.js route starts importing the Edge route's module without a
      // restart: the Node.js route reads its own copy with Node's conditions,
      // and the Edge route keeps the Edge copy (cloudflare/vinext#2935).
      fs.writeFileSync(
        path.join(root, "app/node-route/route.ts"),
        `import { conditions } from "../edge-route/conditions";
export function GET() { return Response.json({ conditions }); }
`,
      );
      await expect
        .poll(async () => (await (await fetch(`${baseUrl}/node-route`)).json()).conditions, {
          timeout: 15_000,
        })
        .toEqual(NODE_SERVER);
      expect((await (await fetch(`${baseUrl}/edge-route`)).json()).conditions).toEqual(
        EDGE_SERVER,
      );
    } finally {
      await server.close();
    }
  }, 120_000);

  it("in a production build", async () => {
    const root = createProject(FILES);
    roots.push(root);
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await builder.buildApp();
    const { startProdServer } = await import("../packages/vinext/src/server/prod-server.js");
    const { server } = await startProdServer({
      port: 0,
      host: "127.0.0.1",
      outDir: path.join(root, "dist"),
      noCompression: true,
      silent: true,
    });
    try {
      const { port } = server.address() as { port: number };
      await expectConditions(`http://127.0.0.1:${port}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 300_000);
});
