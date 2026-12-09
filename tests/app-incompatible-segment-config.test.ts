/**
 * Next.js's compiler rejects the route segment configs Cache Components
 * replaces, and `runtime` under `experimental.useCache`, in every page,
 * layout, route and metadata route module, and a build lists them all.
 *
 * Ported from Next.js: crates/next-custom-transforms/src/transforms/
 * react_server_components.rs (`assert_invalid_api`), and the tests
 * test/e2e/app-dir/cache-components-route-handler-errors,
 * test/e2e/app-dir/cache-components-segment-configs (edge-deduplication) and
 * test/e2e/app-dir/use-cache-segment-configs.
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  createIncompatibleSegmentConfigFileMatcher,
  findIncompatibleSegmentConfigExports,
} from "../packages/vinext/src/plugins/app-incompatible-segment-config.js";
import { symlinkDir } from "./symlink-dir.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");
const FILE = "/project/app/route-with-dynamic/route.ts";

function find(code: string, config: { cacheComponents?: boolean; useCache?: boolean } = {}) {
  return findIncompatibleSegmentConfigExports(code, {
    cacheComponents: config.cacheComponents ?? true,
    useCache: config.useCache ?? config.cacheComponents ?? true,
    filePath: FILE,
  });
}

describe("findIncompatibleSegmentConfigExports", () => {
  it.each(["dynamic", "dynamicParams", "fetchCache", "revalidate", "experimental_ppr", "runtime"])(
    "rejects %s under cacheComponents, at the export's name",
    (name) => {
      expect(find(`import x from "y";\nexport const ${name} = x;\n`)).toEqual([
        {
          start: 32,
          line: 2,
          column: 14,
          message: `Route segment config "${name}" is not compatible with \`nextConfig.cacheComponents\`. Please remove it.`,
        },
      ]);
    },
  );

  it("rejects only runtime under experimental.useCache", () => {
    const code = `export const runtime = 'edge'\nexport const dynamic = 'force-dynamic'\n`;
    expect(find(code, { cacheComponents: false, useCache: true })).toEqual([
      {
        start: 13,
        line: 1,
        column: 14,
        message:
          'Route segment config "runtime" is not compatible with `nextConfig.experimental.useCache`. Please remove it.',
      },
    ]);
  });

  it("accepts every config without cacheComponents or useCache", () => {
    expect(
      find(`export const runtime = 'edge'\nexport const revalidate = 60\n`, {
        cacheComponents: false,
        useCache: false,
      }),
    ).toEqual([]);
  });

  it("reads function exports and the local name of export specifiers", () => {
    const code = [
      "const dynamic = 'force-dynamic'",
      "const value = 60",
      "export { dynamic, value as revalidate }",
      "export function fetchCache() {}",
      "export type runtime = string",
      "export default function Page() { return null }",
    ].join("\n");
    expect(find(code).map((error) => error.message)).toEqual([
      'Route segment config "dynamic" is not compatible with `nextConfig.cacheComponents`. Please remove it.',
      'Route segment config "fetchCache" is not compatible with `nextConfig.cacheComponents`. Please remove it.',
    ]);
  });

  it("checks pages, layouts, routes and metadata routes only", () => {
    const isChecked = createIncompatibleSegmentConfigFileMatcher(["tsx", "ts"]);
    for (const file of [
      "/p/app/page.tsx",
      "/p/app/a/layout.tsx",
      "/p/app/api/route.ts",
      "/p/app/icon.tsx",
      "/p/app/apple-icon1.tsx",
      "/p/app/opengraph-image.tsx",
      "/p/app/twitter-image2.tsx",
      "/p/app/sitemap.ts",
      "/p/app/robots.ts",
      "/p/app/manifest.ts",
    ]) {
      expect(isChecked(file), file).toBe(true);
    }
    for (const file of [
      "/p/app/default.tsx",
      "/p/app/template.tsx",
      "/p/app/lib/data.ts",
      "/p/app/page.mdx",
      "/p/node_modules/pkg/app/page.tsx",
    ]) {
      expect(isChecked(file), file).toBe(false);
    }
  });
});

describe("incompatible segment configs in a build", () => {
  const roots: string[] = [];

  afterAll(async () => {
    await Promise.all(
      roots.map((root) => fs.rm(path.dirname(root), { recursive: true, force: true })),
    );
  });

  async function createApp(files: Record<string, string>, nextConfig: string): Promise<string> {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-incompatible-config-"));
    const root = path.join(fixtureRoot, "app-root");
    roots.push(root);
    // The link goes inside `root`, which has to exist first.
    await fs.mkdir(root, { recursive: true });
    symlinkDir(ROOT_NODE_MODULES, path.join(root, "node_modules"));
    await fs.writeFile(path.join(root, "next.config.mjs"), `export default ${nextConfig};\n`);
    for (const [file, source] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await fs.writeFile(path.join(root, file), source);
    }
    return root;
  }

  async function buildError(root: string): Promise<string> {
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    try {
      await builder.buildApp();
    } catch (error) {
      return String(error instanceof Error ? error.stack : error);
    }
    throw new Error("expected the build to fail");
  }

  it("fails once with every route handler's error under cacheComponents", async () => {
    const root = await createApp(
      {
        "app/layout.tsx":
          "export default function Root({ children }) { return <html><body>{children}</body></html> }\n",
        "app/route-with-dynamic/route.ts":
          "export const dynamic = 'force-static'\nexport function GET() { return new Response('x') }\n",
        "app/route-with-revalidate/route.ts":
          "export const revalidate = 60\nexport function GET() { return new Response('x') }\n",
        "app/route-with-fetchcache/route.ts":
          "export const fetchCache = 'force-cache'\nexport function GET() { return new Response('x') }\n",
      },
      "{ cacheComponents: true }",
    );
    const output = await buildError(root);
    expect(output).toContain("./app/route-with-dynamic/route.ts:1:14");
    expect(output).toContain(
      '"dynamic" is not compatible with `nextConfig.cacheComponents`. Please remove it.',
    );
    expect(output).toContain("./app/route-with-revalidate/route.ts:1:14");
    expect(output).toContain(
      '"revalidate" is not compatible with `nextConfig.cacheComponents`. Please remove it.',
    );
    expect(output).toContain("./app/route-with-fetchcache/route.ts:1:14");
    expect(output).toContain(
      '"fetchCache" is not compatible with `nextConfig.cacheComponents`. Please remove it.',
    );
  }, 120_000);

  it("lists a layout compiled in more than one environment once", async () => {
    const root = await createApp(
      {
        "app/layout.tsx":
          "export const dynamic = 'force-dynamic'\nexport default function Root({ children }) { return <html><body>{children}</body></html> }\n",
        "app/page.tsx": "export default function Page() { return <div>Home</div> }\n",
        "app/edge-with-layout/layout.tsx":
          "export const dynamic = 'force-dynamic'\nexport default function Layout({ children }) { return <div>{children}</div> }\n",
        "app/edge-with-layout/edge/page.tsx":
          "export const runtime = 'edge'\nexport default function Page() { return <div>edge</div> }\n",
      },
      "{ cacheComponents: true }",
    );
    const output = await buildError(root);
    expect(output).toContain("./app/edge-with-layout/layout.tsx");
    expect(output).toContain("./app/edge-with-layout/edge/page.tsx");
    expect(output).toContain(
      '"runtime" is not compatible with `nextConfig.cacheComponents`. Please remove it.',
    );
    expect(output.match(/\.\/app\/layout\.tsx:1:14/g)).toHaveLength(1);
  }, 120_000);

  it("rejects runtime under experimental.useCache", async () => {
    const root = await createApp(
      {
        "app/layout.tsx":
          "export default function Root({ children }) { return <html><body>{children}</body></html> }\n",
        "app/runtime/page.tsx":
          "export const runtime = 'edge'\n\nexport default function Page() { return <div>runtime</div> }\n",
      },
      "{ experimental: { useCache: true } }",
    );
    const output = await buildError(root);
    expect(output).toContain("./app/runtime/page.tsx:1:14");
    expect(output).toContain(
      'Error: Route segment config "runtime" is not compatible with `nextConfig.experimental.useCache`. Please remove it.',
    );
  }, 120_000);
});
