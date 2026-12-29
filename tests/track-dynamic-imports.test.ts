import { describe, expect, it } from "vite-plus/test";
import {
  createTrackDynamicImportsPlugin,
  transformTrackDynamicImports,
} from "../packages/vinext/src/plugins/track-dynamic-imports.js";

const SOURCE = '"vinext/shims/internal/track-dynamic-import"';
const TRACK_IMPORT = `import { trackDynamicImport as __vinext_trackDynamicImport__ } from ${SOURCE};`;

describe("transformTrackDynamicImports", () => {
  it("tracks only each import(), after a semicolonless directive prologue", () => {
    const code = [
      '"use client"',
      'import dynamic from "next/dynamic"',
      'import { io } from "next/cache"',
      "export const Lazy = dynamic(async () => {",
      "  await io()",
      '  return import("./lazy")',
      "})",
      'const loadOther = () => import("./other")',
    ].join("\n");

    expect(transformTrackDynamicImports(code)?.code).toBe(
      [
        '"use client"',
        TRACK_IMPORT,
        "",
        'import dynamic from "next/dynamic"',
        'import { io } from "next/cache"',
        "export const Lazy = dynamic(async () => {",
        "  await io()",
        '  return __vinext_trackDynamicImport__(import("./lazy"))',
        "})",
        'const loadOther = () => __vinext_trackDynamicImport__(import("./other"))',
      ].join("\n"),
    );
  });

  it("tracks nested imports, after a hashbang", () => {
    const code = [
      "#!/usr/bin/env node",
      'export const load = async () => import((await import("./name")).default);',
    ].join("\n");

    expect(transformTrackDynamicImports(code)?.code).toBe(
      [
        "#!/usr/bin/env node",
        TRACK_IMPORT,
        "",
        'export const load = async () => __vinext_trackDynamicImport__(import((await __vinext_trackDynamicImport__(import("./name"))).default));',
      ].join("\n"),
    );
  });

  it("picks a helper name the module doesn't use", () => {
    const code = [
      "const __vinext_trackDynamicImport__ = 1;",
      'export const load = () => import("./x");',
    ].join("\n");

    expect(transformTrackDynamicImports(code)?.code).toBe(
      [
        `import { trackDynamicImport as __vinext_trackDynamicImport1__ } from ${SOURCE};`,
        "const __vinext_trackDynamicImport__ = 1;",
        'export const load = () => __vinext_trackDynamicImport1__(import("./x"));',
      ].join("\n"),
    );
  });

  it("avoids a name the module spells with an escape", () => {
    const code = [
      "const __vinext_\\u0074rackDynamicImport__ = 1;",
      'export const load = () => import("./x");',
    ].join("\n");

    expect(transformTrackDynamicImports(code)?.code).toContain(
      '__vinext_trackDynamicImport1__(import("./x"))',
    );
  });

  it("leaves modules without an import() alone", () => {
    expect(transformTrackDynamicImports('import x from "./x";\nexport default x;')).toBeNull();
    expect(
      transformTrackDynamicImports('export const url = import.meta.url; // import("x")'),
    ).toBeNull();
  });

  it("parses compiled MDX as JSX", () => {
    const code = 'export const Lazy = lazy(() => import("./x"));\nexport default () => <Lazy />;';
    expect(transformTrackDynamicImports(code, "jsx")?.code).toBe(
      [
        TRACK_IMPORT,
        'export const Lazy = lazy(() => __vinext_trackDynamicImport__(import("./x")));',
        "export default () => <Lazy />;",
      ].join("\n"),
    );
  });
});

describe("createTrackDynamicImportsPlugin", () => {
  type Handler = (code: string, id: string) => { code: string } | null;
  const plugin = createTrackDynamicImportsPlugin(() => true);
  const handler = (plugin.transform as { handler: Handler }).handler;
  const code = 'export const load = () => import("./x");';

  it("runs after Vite's import.meta.glob and MDX transforms", () => {
    expect(plugin.enforce).toBe("post");
  });

  it("applies only to the SSR environment of a cacheComponents app", () => {
    type ApplyToEnvironment = (environment: { name: string }) => boolean;
    const applies = plugin.applyToEnvironment as ApplyToEnvironment;
    expect(applies({ name: "ssr" })).toBe(true);
    expect(applies({ name: "rsc" })).toBe(false);
    expect(applies({ name: "client" })).toBe(false);
    const disabled = createTrackDynamicImportsPlugin(() => false);
    expect((disabled.applyToEnvironment as ApplyToEnvironment)({ name: "ssr" })).toBe(false);
  });

  it("leaves CommonJS modules alone, which can't take the helper's import", () => {
    expect(handler(code, "/app/lib/load.cjs")).toBeNull();
    expect(handler(code, "/app/lib/load.cts?v=1")).toBeNull();
    expect(handler(code, "/app/lib/load.mjs")).not.toBeNull();
  });

  it("parses compiled MDX as JSX", () => {
    const mdx = 'const Lazy = lazy(() => import("./x"));\nexport default () => <Lazy />;';
    expect(handler(mdx, "/app/page.mdx")?.code).toContain(
      '__vinext_trackDynamicImport__(import("./x"))',
    );
    // Markdown an MDX compiler compiled, as with `pageExtensions: ["md"]`.
    expect(handler(mdx, "/app/page.md")?.code).toContain(
      '__vinext_trackDynamicImport__(import("./x"))',
    );
  });
});
