import { describe, expect, it } from "vite-plus/test";
import {
  applySourceEdits,
  decodeSourceMapMappings,
  sourcemapThroughEdits,
} from "../packages/vinext/src/utils/sourcemap-edits.js";
import { encodeMappings, perCharacterMappings } from "./sourcemap-test-utils.js";

const mapOf = (mappings: string) => ({
  file: "x.js",
  sources: ["a", "b"],
  names: ["n", "m", "o"],
  mappings,
});

describe("decodeSourceMapMappings", () => {
  const segments = [
    [
      [0, 0, 5, 3],
      [17, 1, 0, 0, 2],
      [600, 0, 4000, 70000],
    ],
    [],
    [[3], [4, 1, 2, 1, 0]],
    [],
  ];

  it("decodes negative and multi-digit deltas", () => {
    // Hand-checked: "AAKG" is [0, 0, +5, +3]; "C" is +1, "D" is -1.
    expect(decodeSourceMapMappings("AAKG;;GAAC,CDAD")).toEqual([
      [[0, 0, 5, 3]],
      [],
      [
        [3, 0, 5, 4],
        [4, -1, 5, 3],
      ],
    ]);
    expect(decodeSourceMapMappings(encodeMappings(segments))).toEqual(segments);
  });

  it("round-trips through magic-string's encoder when nothing is edited", () => {
    // Lines long enough that every column stays on its own line.
    const code = Array.from({ length: 4 }, () => "x".repeat(700)).join("\n");
    const mappings = encodeMappings(segments);
    expect(sourcemapThroughEdits(mapOf(mappings), code, []).mappings).toBe(mappings);
  });
});

describe("sourcemapThroughEdits", () => {
  it("moves segments past each edit and drops the ones inside replaced text", () => {
    const code = "aaa REPLACED bbb\nccc GONE ddd";
    const map = { ...mapOf(perCharacterMappings(code)), sources: ["src.js"] };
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
