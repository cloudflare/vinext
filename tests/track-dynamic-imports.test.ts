import { describe, expect, it } from "vite-plus/test";
import {
  createTrackDynamicImportsPlugins,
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

describe("createTrackDynamicImportsPlugins", () => {
  type Handler = (code: string, id: string) => unknown;
  const [scripts, mdx] = createTrackDynamicImportsPlugins(() => true);
  const handlerOf = (plugin: typeof scripts): Handler =>
    (plugin.transform as { handler: Handler }).handler;
  const code = 'export const load = () => import("./x");';

  it("leaves CommonJS modules alone, which can't take the helper's import", () => {
    expect(handlerOf(scripts)(code, "/app/lib/load.cjs")).toBeNull();
    expect(handlerOf(scripts)(code, "/app/lib/load.cts?v=1")).toBeNull();
    expect(handlerOf(scripts)(code, "/app/lib/load.mjs")).not.toBeNull();
  });

  it("transforms compiled MDX after the MDX compiler", () => {
    expect(mdx.enforce).toBe("post");
    expect(handlerOf(mdx)(code, "/app/page.mdx")).not.toBeNull();
  });
});
