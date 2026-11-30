import { describe, expect, it } from "vite-plus/test";
import { canUseFontCssModule } from "../packages/vinext/src/plugins/font-css.js";

describe("canUseFontCssModule", () => {
  it("accepts server modules of the RSC environment", () => {
    expect(canUseFontCssModule("rsc", 'import x from "next/font/local";')).toBe(true);
    expect(canUseFontCssModule("rsc", '/* "use client" */ const a = "use client";')).toBe(true);
  });

  it("rejects other environments", () => {
    expect(canUseFontCssModule("ssr", "const a = 1;")).toBe(false);
    expect(canUseFontCssModule(undefined, "const a = 1;")).toBe(false);
  });

  it('rejects modules that open with "use client" after whitespace and comments', () => {
    expect(canUseFontCssModule("rsc", '"use client";')).toBe(false);
    expect(canUseFontCssModule("rsc", "\n// note\n/* a\n * b */ 'use client'\n")).toBe(false);
  });

  it("scans an unterminated comment run in linear time", () => {
    const code = `/*${"*//*".repeat(50_000)}`;
    const start = performance.now();
    expect(canUseFontCssModule("rsc", code)).toBe(true);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
