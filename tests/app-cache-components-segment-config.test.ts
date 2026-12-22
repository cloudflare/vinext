/**
 * With `cacheComponents: true`, Next.js rejects the route segment configs that
 * Cache Components replaces. Its RSC transform reports, for a page, layout,
 * route handler or metadata route module that exports one of them:
 *
 *   Route segment config "<name>" is not compatible with
 *   `nextConfig.cacheComponents`. Please remove it. Read more: ...
 *
 * `next build` fails and `next dev` shows the error for the route.
 *
 * Ported from Next.js: test/e2e/app-dir/cache-components-segment-configs
 * https://github.com/vercel/next.js/tree/canary/test/e2e/app-dir/cache-components-segment-configs
 * Next.js source: crates/next-custom-transforms/src/transforms/react_server_components.rs
 */
import path from "node:path";
import mdx from "@mdx-js/rollup";
import { createBuilder, type PluginOption } from "vite";
import { describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import { createIsolatedFixture, startFixtureServer, removeIsolatedFixtureSync } from "./helpers.js";

const FIXTURE_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/app-cache-components-segment-config",
);

function incompatibleMessage(name: string): string {
  return (
    `Route segment config "${name}" is not compatible with \`nextConfig.cacheComponents\`. ` +
    "Please remove it. Read more: https://nextjs.org/docs/app/guides/migrating-to-cache-components"
  );
}

// Each case is a top-level directory of the fixture's app/ and the segment
// configs its entry exports.
const CASES = [
  { dir: "dynamic", file: "page.tsx", exportNames: ["dynamic"] },
  { dir: "revalidate", file: "page.tsx", exportNames: ["revalidate"] },
  { dir: "fetch-cache", file: "page.tsx", exportNames: ["fetchCache"] },
  { dir: "dynamic-params", file: "[slug]/page.tsx", exportNames: ["dynamicParams"] },
  { dir: "runtime", file: "page.tsx", exportNames: ["runtime"] },
  { dir: "experimental-ppr", file: "page.tsx", exportNames: ["experimental_ppr"] },
  { dir: "multiple", file: "page.tsx", exportNames: ["runtime", "dynamic", "fetchCache"] },
  { dir: "layout-config", file: "layout.tsx", exportNames: ["runtime"] },
  { dir: "route-handler", file: "route.ts", exportNames: ["dynamic"] },
  { dir: "metadata-icon", file: "icon.tsx", exportNames: ["runtime"] },
  { dir: "metadata-sitemap", file: "sitemap.ts", exportNames: ["revalidate"] },
  { dir: "export-specifier", file: "page.tsx", exportNames: ["dynamicParams"] },
  { dir: "reexport", file: "page.tsx", exportNames: ["revalidate"] },
  { dir: "escaped-identifier", file: "page.tsx", exportNames: ["revalidate"] },
  // A "use client" entry is checked on its source, by the local name.
  { dir: "client-config-as-other", file: "page.tsx", exportNames: ["runtime"] },
  // Compiled by the @mdx-js/rollup plugin vinext adds, before the check runs.
  { dir: "mdx-page", file: "page.mdx", exportNames: ["revalidate"] },
];

// md-recma needs the app's own MDX plugin, so its test builds it on its own.
const CASE_DIRS = new Set([...CASES.map((c) => c.dir), "md-recma", "instant"]);

/** Copies the fixture with the layout, the root page, app/_lib and only `dir`'s case. */
function isolate(dir: string | null): Promise<string> {
  return createIsolatedFixture(FIXTURE_DIR, "vinext-cc-segcfg-", (src) => {
    const rel = path.relative(FIXTURE_DIR, src).split(path.sep);
    if (rel[0] !== "app" || rel.length < 2) return true;
    return !CASE_DIRS.has(rel[1]) || rel[1] === dir;
  });
}

async function build(
  root: string,
  options: {
    nextConfig?: { cacheComponents?: boolean; experimental?: { useCache?: boolean } };
    plugins?: PluginOption[];
  } = {},
): Promise<unknown> {
  const builder = await createBuilder({
    root,
    configFile: false,
    plugins: [vinext({ appDir: root, nextConfig: options.nextConfig }), ...(options.plugins ?? [])],
    logLevel: "silent",
  });
  try {
    await builder.buildApp();
  } catch (error) {
    return error;
  }
  return undefined;
}

// With `experimental.useCache` on and `cacheComponents` off, Next.js rejects
// only `runtime`, and the message has no "Read more" link.
// Next.js test: crates/next-custom-transforms/tests/errors/react-server-components/server-graph/app-dir/use-cache
const USE_CACHE_RUNTIME_MESSAGE =
  'Route segment config "runtime" is not compatible with `nextConfig.experimental.useCache`. ' +
  "Please remove it.";

// Next.js test: crates/next-custom-transforms/tests/errors/react-server-components/server-graph/app-dir/instant-requires-cache-components
const INSTANT_REQUIRES_CACHE_COMPONENTS_MESSAGE =
  'Route segment config "instant" requires `nextConfig.cacheComponents` to be enabled.';

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { id } = error as Error & { id?: string };
  return `${id ?? ""}\n${error.message}`;
}

describe("cacheComponents rejects incompatible route segment config", () => {
  for (const { dir, file, exportNames } of CASES) {
    it(`fails the build for app/${dir}/${file} exporting ${exportNames.join(", ")}`, async () => {
      const root = await isolate(dir);
      try {
        const error = await build(root);
        expect(error, "the build should fail").toBeDefined();
        const text = errorText(error);
        expect(text).toContain(`./app/${dir}/${file}`);
        for (const name of exportNames) expect(text).toContain(incompatibleMessage(name));
      } finally {
        removeIsolatedFixtureSync(root);
      }
    }, 120_000);
  }

  it("fails the build for an MDX page compiled by the app's own MDX plugin", async () => {
    // The app's plugin comes after vinext's: the check still reads its output.
    const root = await isolate("mdx-page");
    try {
      const error = await build(root, { plugins: [mdx()] });
      expect(error, "the build should fail").toBeDefined();
      const text = errorText(error);
      expect(text).toContain("./app/mdx-page/page.mdx");
      expect(text).toContain(incompatibleMessage("revalidate"));
    } finally {
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);

  it("fails the build for a Markdown page whose MDX compiler adds the export", async () => {
    // `pageExtensions` lists "md", which the app's MDX plugin compiles, and a
    // recma plugin injects the export into the compiled module, as Next.js
    // checks the MDX loader's output.
    const injectRuntimeExport = () => (tree: { body: unknown[] }) => {
      tree.body.unshift({
        type: "ExportNamedDeclaration",
        declaration: {
          type: "VariableDeclaration",
          kind: "const",
          declarations: [
            {
              type: "VariableDeclarator",
              id: { type: "Identifier", name: "runtime" },
              init: { type: "Literal", value: "edge" },
            },
          ],
        },
        specifiers: [],
        source: null,
      });
    };
    const root = await isolate("md-recma");
    try {
      const error = await build(root, { plugins: [mdx({ recmaPlugins: [injectRuntimeExport] })] });
      expect(error, "the build should fail").toBeDefined();
      const text = errorText(error);
      expect(text).toContain("./app/md-recma/page.md");
      expect(text).toContain(incompatibleMessage("runtime"));
    } finally {
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);

  it("builds an app whose entries export none of them", async () => {
    // app/_lib exports `dynamic` and `revalidate`, but it is not an entry, and
    // app/client-export-as-config's "use client" page exports `value as runtime`,
    // and app/ts-import-equals's page has `export import runtime = require(...)`.
    const root = await isolate(null);
    try {
      expect(await build(root)).toBeUndefined();
    } finally {
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);

  it("keeps accepting the route segment configs without cacheComponents", async () => {
    const root = await isolate("multiple");
    try {
      expect(await build(root, { nextConfig: { cacheComponents: false } })).toBeUndefined();
    } finally {
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);

  it("reports the error for the route in dev", async () => {
    const root = await isolate("revalidate");
    const { server, baseUrl } = await startFixtureServer(root);
    try {
      const home = await fetch(`${baseUrl}/`);
      expect(home.status).toBe(200);

      const res = await fetch(`${baseUrl}/revalidate`);
      const body = await res.text();
      expect(res.status).toBe(500);
      // Vite's error overlay page carries the transform error as JSON. As in
      // Next.js's redbox, the message is only the incompatibility text, and the
      // module's project-relative path is its location, the overlay's file.
      const json = /const error = (\{.*\});?\s*$/m.exec(body)?.[1];
      expect(json, "the overlay's error JSON").toBeDefined();
      const error = JSON.parse(json!) as { message: string; id?: string };
      expect(error.message).toBe(incompatibleMessage("revalidate"));
      expect(error.id).toBe("./app/revalidate/page.tsx");
    } finally {
      await server.close();
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);
});

describe("experimental.useCache rejects the runtime route segment config", () => {
  const useCacheOnly = { experimental: { useCache: true } };

  it("fails the build for an entry exporting runtime, reporting only runtime", async () => {
    // app/multiple/page.tsx exports runtime, dynamic and fetchCache.
    const root = await isolate("multiple");
    try {
      const error = await build(root, { nextConfig: useCacheOnly });
      expect(error, "the build should fail").toBeDefined();
      const text = errorText(error);
      expect(text).toContain("./app/multiple/page.tsx");
      expect(text).toContain(USE_CACHE_RUNTIME_MESSAGE);
      expect(text).not.toContain("Read more");
      expect(text).not.toContain('"dynamic"');
      expect(text).not.toContain('"fetchCache"');
    } finally {
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);

  it("fails the build for a metadata route exporting runtime", async () => {
    const root = await isolate("metadata-icon");
    try {
      const error = await build(root, { nextConfig: useCacheOnly });
      expect(error, "the build should fail").toBeDefined();
      const text = errorText(error);
      expect(text).toContain("./app/metadata-icon/icon.tsx");
      expect(text).toContain(USE_CACHE_RUNTIME_MESSAGE);
    } finally {
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);

  it("keeps accepting the other route segment configs", async () => {
    // app/dynamic/page.tsx exports only `dynamic`.
    const root = await isolate("dynamic");
    try {
      expect(await build(root, { nextConfig: useCacheOnly })).toBeUndefined();
    } finally {
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);

  it("reports the cacheComponents message when both are on", async () => {
    const root = await isolate("runtime");
    try {
      const error = await build(root, {
        nextConfig: { cacheComponents: true, experimental: { useCache: true } },
      });
      expect(error, "the build should fail").toBeDefined();
      const text = errorText(error);
      expect(text).toContain(incompatibleMessage("runtime"));
      expect(text).not.toContain("nextConfig.experimental.useCache");
    } finally {
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);
});

describe("the instant route segment config requires cacheComponents", () => {
  it("fails the build for an entry exporting instant without cacheComponents", async () => {
    const root = await isolate("instant");
    try {
      const error = await build(root, { nextConfig: {} });
      expect(error, "the build should fail").toBeDefined();
      const text = errorText(error);
      expect(text).toContain("./app/instant/page.tsx");
      expect(text).toContain(INSTANT_REQUIRES_CACHE_COMPONENTS_MESSAGE);
    } finally {
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);

  it("fails the build with only experimental.useCache on", async () => {
    const root = await isolate("instant");
    try {
      const error = await build(root, { nextConfig: { experimental: { useCache: true } } });
      expect(error, "the build should fail").toBeDefined();
      expect(errorText(error)).toContain(INSTANT_REQUIRES_CACHE_COMPONENTS_MESSAGE);
    } finally {
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);

  it("builds an entry exporting instant with cacheComponents", async () => {
    const root = await isolate("instant");
    try {
      expect(await build(root)).toBeUndefined();
    } finally {
      removeIsolatedFixtureSync(root);
    }
  }, 120_000);
});
