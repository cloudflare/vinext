// Hand-built Source Map v3 mappings for tests (ECMA-426 "Mappings"), so tests
// don't depend on magic-string, which only packages/vinext depends on.

const BASE64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encodeVlq(value: number): string {
  let rest = value < 0 ? -value * 2 + 1 : value * 2;
  let out = "";
  do {
    let digit = rest % 32;
    rest = Math.floor(rest / 32);
    if (rest > 0) digit += 32;
    out += BASE64[digit];
  } while (rest > 0);
  return out;
}

/** Encode absolute segments (`[column]` or `[column, source, line, column, name?]`). */
export function encodeMappings(lines: number[][][]): string {
  let source = 0;
  let sourceLine = 0;
  let sourceColumn = 0;
  let name = 0;
  return lines
    .map((segments) => {
      let column = 0;
      return segments
        .map((segment) => {
          let out = encodeVlq(segment[0] - column);
          column = segment[0];
          if (segment.length >= 4) {
            out += encodeVlq(segment[1] - source) + encodeVlq(segment[2] - sourceLine);
            out += encodeVlq(segment[3] - sourceColumn);
            [, source, sourceLine, sourceColumn] = segment;
          }
          if (segment.length === 5) {
            out += encodeVlq(segment[4] - name);
            name = segment[4];
          }
          return out;
        })
        .join(",");
    })
    .join(";");
}

/**
 * A per-character map of `generated` back to `source` (source index 0):
 * generated line `index + lineOffset` is source line `index`.
 */
export function perCharacterMappings(source: string, lineOffset = 0): string {
  const lines: number[][][] = Array.from({ length: lineOffset }, () => []);
  source.split("\n").forEach((text, line) => {
    // Sourcemap columns count UTF-16 code units, which is what split("")
    // yields (a spread would group surrogate pairs into one entry).
    lines.push(text.split("").map((_, column) => [column, 0, line, column]));
  });
  return encodeMappings(lines);
}
