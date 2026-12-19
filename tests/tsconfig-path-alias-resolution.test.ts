/**
 * Integration tests for tsconfig `paths` → Vite alias conversion.
 *
 * Covers two resolution bugs in the materialized `resolve.alias` entries:
 *
 * 1. Declaration-order shadowing: TypeScript (and Next.js) match `paths`
 *    patterns by longest prefix, regardless of declaration order. Overlapping
 *    patterns like `@/*` + `@/public/*` must resolve `@/public/...` through
 *    the more specific pattern even when `@/*` is declared first.
 *    (Seen on ixartz/Next-js-Boilerplate — every page 500'd.)
 *
 * 2. CSS `@import` hijacking: TypeScript `paths` never apply to CSS in
 *    Next.js — `@import` specifiers in stylesheets use standard bundler
 *    resolution (including package.json `exports`). A tsconfig alias like
 *    `@scope/ui/*` must not rewrite `@import "@scope/ui/globals.css"` inside
 *    a CSS file away from its `exports`-mapped target. JS/TS imports of CSS
 *    files (e.g. `import "@/styles/globals.css"` from a layout) still go
 *    through the alias. (Seen on create-better-t-stack scaffolds — dev 500'd
 *    on every route and the build failed in the analyze step.)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBuilder, createLogger, createServer, type AliasOptions } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  aliasEntriesToRecord,
  buildPagesFixture,
  startFixtureServer,
  fetchHtml,
  testCacheDir,
} from "./helpers.js";

const tmpDirs: string[] = [];

function writeFixtureFile(root: string, filePath: string, content: string) {
  const absPath = path.join(root, filePath);
  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, content);
}

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function linkRepoNodeModules(root: string) {
  const repoNodeModules = path.resolve(import.meta.dirname, "../node_modules");
  try {
    fs.symlinkSync(repoNodeModules, path.join(root, "node_modules"), "dir");
  } catch {
    fs.symlinkSync(repoNodeModules, path.join(root, "node_modules"), "junction");
  }
}

afterAll(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("overlapping tsconfig path aliases (longest prefix wins)", () => {
  function writeOverlappingAliasFixture(root: string) {
    linkRepoNodeModules(root);
    writeFixtureFile(
      root,
      "package.json",
      JSON.stringify({ name: "overlapping-alias-fixture", private: true, type: "module" }),
    );
    // `@/*` is intentionally declared BEFORE the more specific `@/public/*`
    // (matching ixartz/Next-js-Boilerplate). TypeScript matches by longest
    // prefix, not declaration order.
    writeFixtureFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          jsx: "react-jsx",
          paths: {
            "@/*": ["./src/*"],
            "@/public/*": ["./public/*"],
          },
        },
      }),
    );
    writeFixtureFile(
      root,
      "public/assets/images/icon.svg",
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>\n`,
    );
    writeFixtureFile(root, "src/styles/globals.css", `body { background: rgb(250, 250, 249); }\n`);
    writeFixtureFile(
      root,
      "src/lib/greeting.ts",
      `export const greeting = "greeting-through-alias";\n`,
    );
    writeFixtureFile(
      root,
      "src/app/layout.tsx",
      `import "@/styles/globals.css";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
    );
    writeFixtureFile(
      root,
      "src/app/page.tsx",
      `import icon from "@/public/assets/images/icon.svg";
import { greeting } from "@/lib/greeting";

export default function HomePage() {
  return (
    <main>
      <h1>overlapping-alias-page</h1>
      <p data-testid="greeting">{greeting}</p>
      <img data-testid="icon" src={icon.src} alt="icon" />
    </main>
  );
}
`,
    );
  }

  it("serves a page importing through the more specific @/public/* alias", async () => {
    const root = makeTmpDir("vinext-overlapping-alias-");
    writeOverlappingAliasFixture(root);

    const { server, baseUrl } = await startFixtureServer(root, {
      appDir: path.join(root, "src"),
    });
    try {
      const { res, html } = await fetchHtml(baseUrl, "/");
      expect(res.status).toBe(200);
      expect(html).toContain("overlapping-alias-page");
      // `@/lib/greeting` resolves through the general `@/*` alias.
      expect(html).toContain("greeting-through-alias");
      // `@/public/assets/images/icon.svg` must resolve through the more
      // specific `@/public/*` alias to public/, not src/public/. Small SVGs
      // may be inlined as data URIs, so assert the img rendered with a src.
      expect(html).toMatch(/data-testid="icon" src="[^"]+"/);
    } finally {
      await server.close();
    }
  }, 60_000);
});

describe("tsconfig aliases and CSS @import resolution", () => {
  function writeWorkspaceCssFixture(root: string): string {
    // Monorepo-ish layout modeled on create-better-t-stack scaffolds:
    //   packages/ui   — workspace package with exports-mapped CSS
    //   apps/web      — Next.js app whose tsconfig aliases @test/ui/* to the
    //                   package SOURCE dir (which does NOT contain globals.css
    //                   at the aliased location; only `exports` maps it).
    const appRoot = path.join(root, "apps", "web");
    fs.mkdirSync(appRoot, { recursive: true });
    linkRepoNodeModules(root);

    writeFixtureFile(
      root,
      "packages/ui/package.json",
      JSON.stringify({
        name: "@test/ui",
        version: "0.0.0",
        private: true,
        type: "module",
        exports: {
          "./globals.css": "./src/styles/globals.css",
        },
      }),
    );
    writeFixtureFile(
      root,
      "packages/ui/src/styles/globals.css",
      `:root { --ui-token: 1; }\nbody { margin: 0; }\n`,
    );
    writeFixtureFile(
      root,
      "packages/ui/src/components/button.tsx",
      `export function Button() {
  return <button type="button">ui-button-through-alias</button>;
}
`,
    );

    writeFixtureFile(
      appRoot,
      "package.json",
      JSON.stringify({ name: "workspace-css-web", private: true, type: "module" }),
    );
    // Simulate the workspace install: the app resolves @test/ui as a package.
    fs.mkdirSync(path.join(appRoot, "node_modules", "@test"), { recursive: true });
    fs.symlinkSync(
      path.join(root, "packages", "ui"),
      path.join(appRoot, "node_modules", "@test", "ui"),
      "dir",
    );
    writeFixtureFile(
      appRoot,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: {
          jsx: "react-jsx",
          paths: {
            "@/*": ["./src/*"],
            "@test/ui/*": ["../../packages/ui/src/*"],
          },
        },
      }),
    );
    // The CSS @import uses the bare package specifier. Next.js resolves it
    // through the package `exports` map; the tsconfig alias must not rewrite
    // it to packages/ui/src/globals.css (which does not exist).
    writeFixtureFile(
      appRoot,
      "src/index.css",
      `@import "@test/ui/globals.css";\n.web-local { color: red; }\n`,
    );
    writeFixtureFile(
      appRoot,
      "src/app/layout.tsx",
      `import "../index.css";

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
`,
    );
    // JS/TS imports keep resolving through the tsconfig alias — including
    // subpaths that the package `exports` map does not expose.
    writeFixtureFile(
      appRoot,
      "src/app/page.tsx",
      `import { Button } from "@test/ui/components/button";

export default function HomePage() {
  return (
    <main>
      <h1>workspace-css-page</h1>
      <Button />
    </main>
  );
}
`,
    );
    return appRoot;
  }

  it("dev: resolves an exports-mapped CSS @import despite a conflicting alias", async () => {
    const root = makeTmpDir("vinext-workspace-css-dev-");
    const appRoot = writeWorkspaceCssFixture(root);

    const { server, baseUrl } = await startFixtureServer(appRoot, {
      appDir: path.join(appRoot, "src"),
    });
    try {
      const { res, html } = await fetchHtml(baseUrl, "/");
      expect(res.status).toBe(200);
      expect(html).toContain("workspace-css-page");
      expect(html).toContain("ui-button-through-alias");
    } finally {
      await server.close();
    }
  }, 60_000);

  it("build: completes with an exports-mapped CSS @import and a conflicting alias", async () => {
    const root = makeTmpDir("vinext-workspace-css-build-");
    const appRoot = writeWorkspaceCssFixture(root);

    const builder = await createBuilder({
      root: appRoot,
      configFile: false,
      plugins: [vinext({ appDir: path.join(appRoot, "src") })],
      logLevel: "silent",
    });
    await builder.buildApp();

    expect(fs.existsSync(path.join(appRoot, "dist", "server", "index.js"))).toBe(true);
  }, 120_000);
});

// Regression: https://github.com/langgenius/dify/pull/42654
// Explicit bundler aliases must work in CSS even when tsconfig maps the same name.
// Next.js CSS uses the bundler resolver:
// https://github.com/vercel/next.js/blob/canary/packages/next/src/build/webpack/loaders/css-loader/src/index.ts
describe("explicit aliases overriding tsconfig paths", () => {
  function fixture(kind: "object" | "regexp" | "custom" | "next"): {
    root: string;
    alias?: AliasOptions;
  } {
    const root = fs.realpathSync(makeTmpDir("vinext-explicit-css-alias-"));
    linkRepoNodeModules(root);
    writeFixtureFile(root, "package.json", JSON.stringify({ type: "module" }));
    writeFixtureFile(
      root,
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { paths: { "~@/*": ["./*"] } },
      }),
    );
    writeFixtureFile(
      root,
      "app/layout.tsx",
      `import "../style.css";
export default function Layout({ children }) { return <html><body>{children}</body></html>; }`,
    );
    writeFixtureFile(
      root,
      "app/page.tsx",
      `export default function Page() { return <div className="icon">alias</div>; }`,
    );
    writeFixtureFile(root, "style.css", `.icon { background-image: url("~@/icon.svg"); }`);
    writeFixtureFile(
      root,
      "icon.svg",
      `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><path d="M0 0h16v16H0z"/></svg>`,
    );
    if (kind === "next") {
      writeFixtureFile(
        root,
        "next.config.mjs",
        `export default { turbopack: { resolveAlias: { "~@": "./" } } };`,
      );
      return { root };
    }
    return {
      root,
      alias:
        kind === "object"
          ? { "~@": root }
          : kind === "custom"
            ? [
                {
                  find: "~@",
                  replacement: "/missing",
                  customResolver: () => ({ id: path.join(root, "icon.svg") }),
                },
              ]
            : [{ find: /^~@(?=\/)/, replacement: root }],
    };
  }

  it.each(["object", "regexp", "custom", "next"] as const)(
    "dev: preserves an explicit %s alias across server restarts",
    async (kind) => {
      const { root, alias } = fixture(kind);
      const server = await createServer({
        root,
        cacheDir: testCacheDir(root),
        configFile: false,
        plugins: [vinext({ appDir: root })],
        resolve: { alias },
        logLevel: "silent",
        server: { middlewareMode: true },
      });
      try {
        const result = await server.transformRequest("/style.css");
        expect(result?.code).not.toContain("~@/");
        expect(result?.code).toContain("icon.svg");
        await server.restart();
        const restarted = await server.transformRequest("/style.css");
        expect(restarted?.code).not.toContain("~@/");
        expect(restarted?.code).toContain("icon.svg");
      } finally {
        await server.close();
      }
    },
    60_000,
  );

  it.each(["object", "regexp", "custom", "next"] as const)(
    "build: emits CSS assets with an explicit %s alias",
    async (kind) => {
      const { root, alias } = fixture(kind);
      const builder = await createBuilder({
        root,
        configFile: false,
        plugins: [vinext({ appDir: root })],
        resolve: { alias },
        logLevel: "silent",
        build: { assetsInlineLimit: 0 },
      });
      await builder.buildApp();
      const clientDir = path.join(root, "dist/client");
      const files = fs.readdirSync(clientDir, { recursive: true }).map(String);
      const css = files
        .filter((file) => file.endsWith(".css"))
        .map((file) => fs.readFileSync(path.join(clientDir, file), "utf8"))
        .join("\n");
      expect(css).toContain("background-image:");
      expect(css).not.toContain("~@/");
      const urls = [...css.matchAll(/url\(["']?([^)"']+)["']?\)/g)].map((match) => match[1]);
      expect(urls.length).toBeGreaterThan(0);
      for (const url of urls) {
        expect(fs.existsSync(path.join(clientDir, url.replace(/^\//, "")))).toBe(true);
      }
    },
    120_000,
  );
});

// Ported from Next.js: test/e2e/typescript-paths/test/index.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/typescript-paths/test/index.test.ts
// Next.js tries every `paths` target in order and never resolves to a `.d.ts`
// target (webpack: build/webpack/plugins/jsconfig-paths-plugin.ts; Turbopack:
// turbopack/crates/turbopack-resolve/src/typescript.rs).
describe("tsconfig path targets (fallbacks and .d.ts)", () => {
  const fixtureDir = path.resolve(import.meta.dirname, "fixtures/tsconfig-paths-fallbacks");
  const pages = [
    ["/resolve-order", "Hello from a"],
    ["/resolve-fallback", "Hello from only b"],
    ["/alias-to-d-ts", "Not aliased to d.ts file"],
    // `lib/missing/*` doesn't resolve, so the fixed `lib/fixed.ts` target wins
    // over the later `lib/b/*`.
    ["/resolve-fixed", "Hello from fixed"],
    // The import's `?raw` query carries over to the fixed fallback.
    ["/resolve-fixed-raw", "fixed-source-marker"],
    ["/resolve-fixed-exact-raw", "fixed-source-marker"],
  ] as const;

  it("resolves the first matching target and skips .d.ts targets in dev", async () => {
    const { server, baseUrl } = await startFixtureServer(fixtureDir);
    try {
      const results = [];
      for (const [pathname, text] of pages) {
        const { res, html } = await fetchHtml(baseUrl, pathname);
        results.push([pathname, res.status, html.includes(text)]);
      }
      expect(results).toEqual(pages.map(([pathname]) => [pathname, 200, true]));

      // A key with only declaration targets resolves the specifier as written,
      // and still shadows broader keys: tsconfig.json's `@types-only` replaces
      // the parent's runtime target, and `@lib/typed` / `@lib/types/*` are
      // never handled by `@lib/*`. (Vite's native resolve.tsconfigPaths may
      // still resolve them to the .d.ts file.)
      const aliasEntries = server.config.resolve.alias as {
        find: string | RegExp;
        replacement: string;
        customResolver?: unknown;
      }[];
      const aliases = aliasEntriesToRecord(aliasEntries);
      expect(aliases[String(/^d-ts-alias(?=[?#]|$)/)]).toMatch(/components\/alias-to-d-ts\.tsx$/);
      const findIndex = (find: string) => aliasEntries.findIndex((e) => String(e.find) === find);
      const passThroughEntries = [
        [String(/^@types-only(?=[?#]|$)/), "@types-only"],
        [String(/^@lib\/typed(?=[?#]|$)/), "@lib/typed"],
        [String(/^@lib\/types\//), "@lib/types/"],
      ] as const;
      for (const [find, replacement] of passThroughEntries) {
        const entry = aliasEntries[findIndex(find)]!;
        expect(entry.replacement).toBe(replacement);
        expect(await (entry.customResolver as (id: string) => unknown)(replacement)).toBeNull();
        expect(findIndex(find)).toBeLessThan(findIndex("@lib"));
      }
      // Exact keys also match before a query/hash, so `@lib/typed?raw` never
      // reaches `@lib/*`.
      const typedFind = aliasEntries[findIndex(String(/^@lib\/typed(?=[?#]|$)/))]!.find as RegExp;
      expect(
        ["@lib/typed?raw", "@lib/typed#x", "@lib/typedx"].map((id) => typedFind.test(id)),
      ).toEqual([true, true, false]);
      // Like Next.js, `@lib/types/*` matches paths below `@lib/types` only.
      const typesFind = aliasEntries[findIndex(String(/^@lib\/types\//))]!.find as RegExp;
      expect(["@lib/types", "@lib/types/x"].map((id) => typesFind.test(id))).toEqual([false, true]);
    } finally {
      await server.close();
    }
  }, 60_000);

  // A config whose only keys have declaration targets still adds alias entries
  // with a customResolver, so Vite's deprecation warning stays filtered.
  it("filters the customResolver deprecation warning for declaration-only keys", async () => {
    const warnings: string[] = [];
    const customLogger = createLogger("warn");
    customLogger.warn = (msg) => {
      warnings.push(msg);
    };
    const root = path.resolve(import.meta.dirname, "fixtures/tsconfig-paths-declaration-only");
    const server = await createServer({
      root,
      cacheDir: testCacheDir(root),
      configFile: false,
      customLogger,
      plugins: [vinext({ disableAppRouter: true })],
      server: { port: 0 },
    });
    try {
      expect(warnings.filter((msg) => msg.includes("customResolver"))).toEqual([]);
    } finally {
      await server.close();
    }
  }, 60_000);

  // TypeScript accepts native separators in `paths` targets on Windows.
  it.runIf(process.platform === "win32")(
    "resolves fallback targets written with Windows separators",
    async () => {
      const { server, baseUrl } = await startFixtureServer(
        path.resolve(import.meta.dirname, "fixtures/tsconfig-paths-windows-separators"),
      );
      try {
        const { res, html } = await fetchHtml(baseUrl, "/");
        expect(res.status).toBe(200);
        expect(html).toContain("Hello from a Windows-separated fallback");
      } finally {
        await server.close();
      }
    },
    60_000,
  );

  it("resolves the first matching target and skips .d.ts targets in a production build", async () => {
    const entryPath = await buildPagesFixture(fixtureDir);
    try {
      const entry = fs.readFileSync(entryPath, "utf-8");
      for (const [, text] of pages) {
        expect(entry).toContain(text);
      }
    } finally {
      fs.rmSync(path.dirname(path.dirname(entryPath)), { recursive: true, force: true });
    }
  }, 120_000);
});
