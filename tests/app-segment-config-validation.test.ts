/**
 * Next.js validates a segment's Cache Components config while it reads the
 * segment (`getAppPageStaticInfo` and `parseAppSegmentConfig`): `prefetch`
 * takes "auto", "partial" or "force-disabled", and `instant`, `prefetch` and
 * `ensureStatic` need a Server Component module and `cacheComponents` (#849).
 *
 * Ported from Next.js: packages/next/src/build/analysis/get-page-static-info.ts
 * and packages/next/src/build/segment-config/app/app-segment-config.ts
 */
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createBuilder } from "vite";
import { afterAll, describe, expect, it } from "vite-plus/test";
import vinext from "../packages/vinext/src/index.js";
import {
  validateAppSegmentConfigExports,
  validateAppSegmentConfigReexports,
} from "../packages/vinext/src/plugins/app-segment-config-validation.js";
import { symlinkDir } from "./symlink-dir.js";

const ROOT_NODE_MODULES = path.resolve(import.meta.dirname, "../node_modules");
const PAGE = "export default function Page() { return null; }\n";

function validate(code: string, cacheComponents = true): void {
  validateAppSegmentConfigExports(code, {
    cacheComponents,
    filePath: "/project/app/blog/page.tsx",
    page: "/blog/page",
  });
}

describe("validateAppSegmentConfigExports", () => {
  it("accepts the prefetch values and the configs in a Server Component module", () => {
    for (const value of ["auto", "partial", "force-disabled"]) {
      expect(() =>
        validate(`export const prefetch = ${JSON.stringify(value)};\n${PAGE}`),
      ).not.toThrow();
    }
    expect(() =>
      validate(`export const instant = false;\nexport const ensureStatic = "shell";\n${PAGE}`),
    ).not.toThrow();
    // A module without the configs is left alone, Cache Components or not.
    expect(() =>
      validate(`"use client";\nexport const revalidate = 60;\n${PAGE}`, false),
    ).not.toThrow();
  });

  it("rejects an unknown prefetch value", () => {
    expect(() => validate(`export const prefetch = "allow-runtime";\n${PAGE}`)).toThrow(
      'Invalid prefetch value "allow-runtime" on "/blog/page", must be "auto", "partial", or "force-disabled".',
    );
  });

  it.each(["instant", "prefetch", "ensureStatic"])(
    'rejects %s in a "use client" module',
    (exportName) => {
      const value =
        exportName === "prefetch" ? '"partial"' : exportName === "instant" ? "false" : '"shell"';
      expect(() =>
        validate(`"use client";\nexport const ${exportName} = ${value};\n${PAGE}`),
      ).toThrow(
        `"${exportName}" is a route segment config and can only be used when the segment is a Server Component module. Remove the "use client" directive from "/project/app/blog/page.tsx" to use this API.`,
      );
    },
  );

  it.each(["instant", "prefetch", "ensureStatic"])(
    "rejects %s without cacheComponents",
    (exportName) => {
      expect(() =>
        validate(`const config = {};\nexport { config as ${exportName} };\n${PAGE}`, false),
      ).toThrow(
        `Route "/blog/page" cannot use \`export const ${exportName} = ...\` without enabling \`cacheComponents\`.`,
      );
    },
  );

  it("ignores type-only exports and names that only appear in the code", () => {
    expect(() =>
      validate(
        `type prefetch = "x";\nexport type { prefetch };\nconst instant = 1;\nconsole.log(instant);\n${PAGE}`,
        false,
      ),
    ).not.toThrow();
  });
});

// Ported from Next.js: test/e2e/app-dir/app-edge/app-edge-invalid-reexport.test.ts
// https://github.com/vercel/next.js/blob/v16.4.6/test/e2e/app-dir/app-edge/app-edge-invalid-reexport.test.ts
// Turbopack fails the build on a segment config exported through a specifier
// (crates/next-core/src/segment_config.rs, "It mustn't be reexported.").
describe("validateAppSegmentConfigReexports", () => {
  const validateReexports = (code: string) =>
    validateAppSegmentConfigReexports(code, "/project/app/export/inherit/page.tsx");

  it("rejects each re-exported segment config, in order", () => {
    expect(() =>
      validateReexports("export { default, runtime, preferredRegion } from '../basic/page'"),
    ).toThrow(
      "Next.js can't recognize the exported `runtime` field in route. It mustn't be reexported.\n\n" +
        "Next.js can't recognize the exported `preferredRegion` field in route. It mustn't be reexported.",
    );
  });

  it.each([
    ["a local specifier", 'const dynamic = "force-static";\nexport { dynamic };'],
    ["a renamed specifier", "const seconds = 60;\nexport { seconds as revalidate };"],
    ["a re-export of config", "export { config } from './shared';"],
  ])("rejects %s", (_name, code) => {
    expect(() => validateReexports(`${code}\n${PAGE}`)).toThrow("It mustn't be reexported.");
  });

  it.each([
    ["a declared export", 'export const runtime = "edge";'],
    ["a re-exported default", "export { default } from './other';"],
    ["a type-only specifier", "type runtime = string;\nexport type { runtime };"],
    ["another name", "const region = 'iad1';\nexport { region };"],
  ])("accepts %s", (_name, code) => {
    expect(() => validateReexports(code)).not.toThrow();
  });
});

describe("App segment config validation in a build", () => {
  const roots: string[] = [];

  afterAll(async () => {
    await Promise.all(
      roots.map((root) => fs.rm(path.dirname(root), { recursive: true, force: true })),
    );
  });

  it("fails the build for a layout's prefetch without cacheComponents", async () => {
    const fixtureRoot = await fs.mkdtemp(path.join(os.tmpdir(), "vinext-segment-config-"));
    const root = path.join(fixtureRoot, "app-root");
    roots.push(root);
    await fs.mkdir(path.join(root, "app/blog"), { recursive: true });
    symlinkDir(ROOT_NODE_MODULES, path.join(root, "node_modules"));
    await fs.writeFile(
      path.join(root, "app/layout.tsx"),
      `export default function RootLayout({ children }: { children: React.ReactNode }) {
  return <html><body>{children}</body></html>;
}
`,
    );
    await fs.writeFile(path.join(root, "app/page.tsx"), PAGE);
    await fs.writeFile(
      path.join(root, "app/blog/layout.tsx"),
      `export const prefetch = "partial";
export default function BlogLayout({ children }: { children: React.ReactNode }) {
  return children;
}
`,
    );
    await fs.writeFile(path.join(root, "app/blog/page.tsx"), PAGE);
    const builder = await createBuilder({
      root,
      configFile: false,
      plugins: [vinext({ appDir: root })],
      logLevel: "silent",
    });
    await expect(builder.buildApp()).rejects.toThrow(
      'Route "/blog/layout" cannot use `export const prefetch = ...` without enabling `cacheComponents`.',
    );
  }, 120_000);
});
