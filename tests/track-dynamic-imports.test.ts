import { describe, expect, it } from "vite-plus/test";
import { transformTrackDynamicImports } from "../packages/vinext/src/plugins/track-dynamic-imports.js";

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
});
