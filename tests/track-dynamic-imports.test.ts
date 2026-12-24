import { describe, expect, it } from "vite-plus/test";
import { transformTrackDynamicImports } from "../packages/vinext/src/plugins/track-dynamic-imports.js";

const TRACK_IMPORT =
  'import { trackDynamicImport as __vinext_trackDynamicImport__ } from "vinext/shims/internal/track-dynamic-import";';

describe("transformTrackDynamicImports", () => {
  it("tracks only the import() of a next/dynamic() loader, after the directive prologue", () => {
    const code = [
      '"use client";',
      'import dynamic from "next/dynamic";',
      'import { io } from "next/cache";',
      "export const Lazy = dynamic(async () => {",
      "  await io();",
      '  return import("./lazy");',
      "});",
      'const other = import("./other");',
    ].join("\n");

    const result = transformTrackDynamicImports(code);

    expect(result?.code).toBe(
      [
        `"use client";${TRACK_IMPORT}`,
        "",
        'import dynamic from "next/dynamic";',
        'import { io } from "next/cache";',
        "export const Lazy = dynamic(async () => {",
        "  await io();",
        '  return __vinext_trackDynamicImport__(import("./lazy"));',
        "});",
        'const other = import("./other");',
      ].join("\n"),
    );
  });

  it("tracks nested imports and the object form's loader", () => {
    const code = [
      'import load from "next/dynamic";',
      'export const A = load({ loader: async () => import((await import("./name")).default) });',
    ].join("\n");

    expect(transformTrackDynamicImports(code)?.code).toBe(
      [
        TRACK_IMPORT,
        'import load from "next/dynamic";',
        'export const A = load({ loader: async () => __vinext_trackDynamicImport__(import((await __vinext_trackDynamicImport__(import("./name"))).default)) });',
      ].join("\n"),
    );
  });

  it("leaves modules without a next/dynamic() import() alone", () => {
    expect(transformTrackDynamicImports('const x = import("./x");')).toBeNull();
    expect(
      transformTrackDynamicImports('import dynamic from "next/dynamic";\nexport const y = 1;'),
    ).toBeNull();
  });
});
