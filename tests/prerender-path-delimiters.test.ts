// Prerendered params become file paths, so a decoded path delimiter must never
// leave its segment, and no artifact may be written outside the output
// directory. Ported from Next.js 16.4.6:
// packages/next/src/shared/lib/router/utils/escape-path-delimiters.ts and
// packages/next/src/server/lib/incremental-cache/file-system-cache.ts (getFilePath)
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { resolvePrerenderOutputFile } from "../packages/vinext/src/build/prerender.js";
import { escapePathDelimiters } from "../packages/vinext/src/utils/escape-path-delimiters.js";

describe("escapePathDelimiters", () => {
  it("escapes a decoded `\\` as well as `/`, `#` and `?`", () => {
    expect(escapePathDelimiters("..\\..\\etc")).toBe("..%5C..%5Cetc");
    expect(escapePathDelimiters("a/b#c?d")).toBe("a%2Fb%23c%3Fd");
    expect(escapePathDelimiters("café")).toBe("café");
  });

  it("escapes their encoded forms too with escapeEncoded", () => {
    expect(escapePathDelimiters("%5c%2F%23%3f", true)).toBe("%255c%252F%2523%253f");
    expect(escapePathDelimiters("%5c", false)).toBe("%5c");
  });
});

describe("resolvePrerenderOutputFile", () => {
  const outDir = path.resolve("/tmp/vinext-prerender-out");

  it("resolves an output path inside the output directory", () => {
    expect(resolvePrerenderOutputFile(outDir, "blog/post.html")).toBe(
      path.join(outDir, "blog", "post.html").replaceAll("\\", "/"),
    );
    expect(resolvePrerenderOutputFile(outDir, "posts/..%5C..%5Cetc.html")).toBe(
      `${outDir.replaceAll("\\", "/")}/posts/..%5C..%5Cetc.html`,
    );
  });

  it("refuses one that would land outside it", () => {
    for (const relativePath of ["../escape.html", "blog/../../escape.html", "/etc/passwd"]) {
      expect(() => resolvePrerenderOutputFile(outDir, relativePath)).toThrow("Invalid file path");
    }
    // A sibling directory sharing the root's name as a prefix is outside too.
    expect(() =>
      resolvePrerenderOutputFile(outDir, "../vinext-prerender-out-sibling/page.html"),
    ).toThrow("Invalid file path");
  });
});
