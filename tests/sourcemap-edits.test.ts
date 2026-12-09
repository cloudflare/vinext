import MagicString, { SourceMap, type SourceMapSegment } from "magic-string";
import { describe, expect, it } from "vite-plus/test";
import {
  applySourceEdits,
  decodeSourceMapMappings,
  sourcemapThroughEdits,
} from "../packages/vinext/src/utils/sourcemap-edits.js";

describe("decodeSourceMapMappings", () => {
  it("decodes what magic-string encodes, with negative and multi-digit deltas", () => {
    const mappings: SourceMapSegment[][] = [
      [[0, 0, 5, 3], [17, 1, 0, 0, 2], [600, 0, 4000, 70000]],
      [],
      [[3], [4, 1, 2, 1, 0]],
      [],
    ];
    const encoded = new SourceMap({ file: "x.js", sources: ["a", "b"], names: ["n", "m", "o"], mappings });
    expect(decodeSourceMapMappings(encoded.mappings)).toEqual(mappings);
  });
});

describe("sourcemapThroughEdits", () => {
  it("moves segments past each edit and drops the ones inside replaced text", () => {
    const code = "aaa REPLACED bbb\nccc GONE ddd";
    const map = new MagicString(code).generateMap({ hires: true, source: "src.js", includeContent: true });
    const edits = [
      { start: 4, end: 12, content: "X" },
      { start: 21, end: 25, content: "LONGER\nLINE" },
    ];
    const next = applySourceEdits(code, edits);
    expect(next).toBe("aaa X bbb\nccc LONGER\nLINE ddd");

    const moved = decodeSourceMapMappings(sourcemapThroughEdits(map, code, edits).mappings);
    // "bbb" moved left on line 0; nothing of "REPLACED" past its first char.
    expect(moved[0].map(([column]) => column)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(moved[0][4]).toEqual([4, 0, 0, 4]);
    expect(moved[0][6]).toEqual([6, 0, 0, 13]);
    // "ddd" now sits on a new third line, still pointing at line 1 of src.js.
    expect(moved[2].find(([column]) => column === 5)).toEqual([5, 0, 1, 9]);
  });
});
