/**
 * The barrel entry of an optimized package is picked from `exports["."]` in the
 * package's own key order, as Node, Vite, webpack and Turbopack do. lucide-react
 * 1.x lists `module` (ESM) before `node` (CommonJS), so its ESM barrel must be
 * analyzed and the import rewritten.
 */
import { afterAll, afterEach, describe, it, expect } from "vite-plus/test";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createServer, type Plugin, type ViteDevServer } from "vite-plus";
import { createOptimizeImportsPlugin } from "../packages/vinext/src/plugins/optimize-imports.js";
import { toSlash } from "pathslash";
import { buildAppFixture, startFixtureServer } from "./helpers.js";

const FIXTURE_ROOT = toSlash(
  path.resolve(import.meta.dirname, "fixtures/optimize-imports-node-cjs"),
);

function unwrapHook(hook: any): ((...args: any[]) => any) | undefined {
  return typeof hook === "function" ? hook : hook?.handler;
}

// The plugin resolves the barrel entry with Vite's resolver, so the transform
// runs with one whose server environments use Vite's default conditions.
let resolverServer: ViteDevServer | undefined;
afterAll(async () => {
  await resolverServer?.close();
});

async function resolverContext(envName: string) {
  resolverServer ??= await createServer({
    root: FIXTURE_ROOT,
    configFile: false,
    logLevel: "silent",
    // No dependency scan: the fixture's real dev server owns its .vite cache.
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, watch: null },
    environments: Object.fromEntries(
      ["rsc", "ssr"].map((name) => [
        name,
        {
          optimizeDeps: { noDiscovery: true, include: [] },
          resolve: {
            noExternal: true,
            conditions: name === "rsc" ? ["react-server", "module", "node"] : ["module", "node"],
          },
        },
      ]),
    ),
  });
  const container = resolverServer.environments[envName].pluginContainer;
  return { environment: { name: envName }, resolve: container.resolveId.bind(container) };
}

async function transformImport(
  packageName: string,
  envName: string,
  code = `import { Monitor } from "${packageName}";\nexport default Monitor;`,
) {
  const plugin = createOptimizeImportsPlugin(
    () => ({ optimizePackageImports: [packageName] }) as any,
  ) as Plugin;
  await unwrapHook((plugin as any).buildStart)?.call(plugin);

  const transform = unwrapHook(plugin.transform)!;
  const result = await transform.call(
    { ...plugin, ...(await resolverContext(envName)) },
    code,
    path.posix.join(FIXTURE_ROOT, "app/page.tsx"),
  );
  return result?.code ?? "<import left unchanged>";
}

describe("optimize-imports barrel entry with a CJS `node` export condition", () => {
  for (const envName of ["rsc", "ssr"]) {
    it(`rewrites the barrel import to the ESM icon module when \`module\` comes first (${envName})`, async () => {
      const code = await transformImport("node-cjs-icons", envName);
      expect(code).toContain(
        path.posix.join(FIXTURE_ROOT, "node_modules/node-cjs-icons/dist/esm/icons/monitor.mjs"),
      );
      expect(code).not.toContain(`from "node-cjs-icons"`);
    });

    it(`rewrites an export of a "use client" module to that module (${envName})`, async () => {
      // Like lucide-react 1.x, LucideProvider lives in a module that starts with
      // `"use strict"; "use client";`, so in RSC it must stay a client reference.
      const code = await transformImport(
        "node-cjs-icons",
        envName,
        `import { LucideProvider, Monitor } from "node-cjs-icons";\nexport { LucideProvider, Monitor };`,
      );
      expect(code).toContain(
        path.posix.join(FIXTURE_ROOT, "node_modules/node-cjs-icons/dist/esm/context.mjs"),
      );
      expect(code).toContain(
        path.posix.join(FIXTURE_ROOT, "node_modules/node-cjs-icons/dist/esm/icons/monitor.mjs"),
      );
      expect(code).not.toContain(`from "node-cjs-icons"`);
    });

    it(`keeps the barrel import when \`node\` comes first (${envName})`, async () => {
      // Next.js resolves this package to its CommonJS build too, so there is
      // no ESM barrel to analyze and the import stays as written.
      const code = await transformImport("node-first-icons", envName);
      expect(code).toBe("<import left unchanged>");
    });
  }
});

// The icons read LucideProvider's context in a "use client" module, so the
// rewritten imports must load the same context module instance as the icons.
describe("optimize-imports rewritten ESM barrel renders", () => {
  const strokes = (html: string) => ({
    server: /<section id="server">.*?stroke="(\w+)"/s.exec(html)?.[1],
    client: /<section id="client">.*?stroke="(\w+)"/s.exec(html)?.[1],
  });

  let server: ViteDevServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it("passes LucideProvider's context to the icons in dev", async () => {
    const started = await startFixtureServer(FIXTURE_ROOT);
    server = started.server;
    const response = await fetch(`${started.baseUrl}/`);
    expect(response.status).toBe(200);
    expect(strokes(await response.text())).toEqual({ server: "red", client: "blue" });

    // The render goes through the rewritten imports, not the barrel. Vite
    // serves them as root-relative ids.
    const contextModule = `"/node_modules/node-cjs-icons/dist/esm/context.mjs`;
    for (const [envName, file] of [
      ["rsc", "app/page.tsx"],
      ["ssr", "app/client.tsx"],
    ]) {
      const result = await server.environments[envName].transformRequest(
        path.posix.join(FIXTURE_ROOT, file),
      );
      expect(result?.code).toContain(contextModule);
      expect(result?.code).not.toContain(`"node-cjs-icons"`);
    }
  }, 60000);

  it("passes LucideProvider's context to the icons in a production build", async () => {
    const entry = await buildAppFixture(FIXTURE_ROOT);
    const built = (await import(pathToFileURL(entry).href)) as {
      default: (request: Request) => Promise<Response>;
    };
    const response = await built.default(new Request("http://localhost/"));
    expect(response.status).toBe(200);
    expect(strokes(await response.text())).toEqual({ server: "red", client: "blue" });
  }, 120000);
});
