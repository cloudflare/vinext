import { describe, expect, it } from "vite-plus/test";
import { importBuildValues } from "../packages/vinext/src/build/build-values-module.js";

describe("importBuildValues", () => {
  it("binds the exact import.meta property to the leaf module", () => {
    const result = importBuildValues(
      "export const id = import.meta.__vinextBuildValues.__VINEXT_BUILD_ID;\n",
      "entries/index.js",
    );
    expect(result?.code).toContain("export const id = __vinext_build_values.__VINEXT_BUILD_ID;");
    expect(result?.code).toContain(
      'import { __vinext_build_values as __vinext_build_values } from "../__vinext_build_values.js";',
    );
  });

  it("leaves a longer property that continues with an astral identifier character", () => {
    // U+10400 is ID_Continue but takes two UTF-16 code units.
    const code = "export const value = import.meta.__vinextBuildValues\u{10400};\n";
    expect(importBuildValues(code, "index.js")).toBeNull();
  });

  it("leaves a longer property that continues with a Unicode escape", () => {
    for (const escape of ["\\u0061", "\\u{61}"]) {
      const code = `export const value = import.meta.__vinextBuildValues${escape};\n`;
      expect(importBuildValues(code, "index.js")).toBeNull();
    }
  });
});
