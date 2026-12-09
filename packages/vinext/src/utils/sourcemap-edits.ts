import { SourceMap, type SourceMapSegment } from "magic-string";

/** Replace `code.slice(start, end)` with `content`. */
export type SourceEdit = { start: number; end: number; content: string };

/**
 * The fields of an output chunk's sourcemap this module reads. Rolldown's
 * output `SourceMap` allows `null` sources and carries both `ignoreList` and
 * the deprecated `x_google_ignoreList`, so the shape accepts all of them.
 */
export type ChunkSourceMap = {
  file?: string | null;
  sources: Array<string | null>;
  sourcesContent?: Array<string | null> | null;
  names: string[];
  mappings: string;
  ignoreList?: number[] | null;
  x_google_ignoreList?: number[] | null;
  debugId?: string | null;
};

// The base64 alphabet is ASCII, so splitting into UTF-16 code units yields
// exactly one digit per entry.
const BASE64_DIGITS = new Map(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    .split("")
    .map((char, index) => [char, index] as const),
);

/**
 * Decode a Source Map v3 `mappings` string into absolute segments, the form
 * magic-string's SourceMap encodes back (ECMA-426 "Mappings").
 */
export function decodeSourceMapMappings(mappings: string): SourceMapSegment[][] {
  const lines: SourceMapSegment[][] = [];
  let line: SourceMapSegment[] = [];
  let generatedColumn = 0;
  let source = 0;
  let sourceLine = 0;
  let sourceColumn = 0;
  let name = 0;
  const fields: number[] = [];
  const endSegment = (): void => {
    if (fields.length === 0) return;
    generatedColumn += fields[0];
    if (fields.length < 4) {
      line.push([generatedColumn]);
    } else {
      source += fields[1];
      sourceLine += fields[2];
      sourceColumn += fields[3];
      if (fields.length < 5) {
        line.push([generatedColumn, source, sourceLine, sourceColumn]);
      } else {
        name += fields[4];
        line.push([generatedColumn, source, sourceLine, sourceColumn, name]);
      }
    }
    fields.length = 0;
  };

  let value = 0;
  let scale = 1;
  for (const char of mappings) {
    if (char === ";" || char === ",") {
      endSegment();
      if (char === ";") {
        lines.push(line);
        line = [];
        generatedColumn = 0;
      }
      continue;
    }
    const digit = BASE64_DIGITS.get(char);
    if (digit === undefined) throw new Error(`Invalid sourcemap mappings character "${char}"`);
    // Base64 VLQ: 5 value bits per digit, least significant first; bit 6
    // continues the number; the lowest bit of the result is the sign.
    value += (digit & 31) * scale;
    if (digit & 32) {
      scale *= 32;
      continue;
    }
    const magnitude = Math.floor(value / 2);
    fields.push(value % 2 === 1 ? -magnitude : magnitude);
    value = 0;
    scale = 1;
  }
  endSegment();
  lines.push(line);
  return lines;
}

function lineStarts(code: string): number[] {
  const starts = [0];
  for (let index = code.indexOf("\n"); index !== -1; index = code.indexOf("\n", index + 1)) {
    starts.push(index + 1);
  }
  return starts;
}

/** Index of the last entry of an ascending array that is `<= value`. */
function lastAtMost(values: readonly number[], value: number): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle] <= value) low = middle + 1;
    else high = middle;
  }
  return low - 1;
}

/** Apply non-overlapping edits to `code`. */
export function applySourceEdits(code: string, edits: readonly SourceEdit[]): string {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  let output = "";
  let position = 0;
  for (const edit of sorted) {
    output += code.slice(position, edit.start) + edit.content;
    position = edit.end;
  }
  return output + code.slice(position);
}

/**
 * The sourcemap of `code` after `edits`, given the map `code` already had.
 *
 * Each segment keeps its original source position and moves to where its
 * generated text ended up, so the map still points into the original sources.
 * A segment inside replaced text has no counterpart and is dropped; one at the
 * start of a replacement maps the replacement's start. A map generated for the
 * edit alone (MagicString#generateMap) would instead point back into the
 * pre-edit chunk and lose the sources.
 */
export function sourcemapThroughEdits(
  map: ChunkSourceMap,
  code: string,
  edits: readonly SourceEdit[],
): SourceMap & { ignoreList?: number[] } {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  const ends = sorted.map((edit) => edit.end);
  // shifts[n]: how far text after the first n edits moved.
  const shifts = [0];
  for (const edit of sorted) {
    shifts.push(shifts.at(-1)! + edit.content.length - (edit.end - edit.start));
  }
  const oldLineStarts = lineStarts(code);
  const newLineStarts = lineStarts(applySourceEdits(code, sorted));

  const mappings: SourceMapSegment[][] = newLineStarts.map(() => []);
  const decoded = decodeSourceMapMappings(map.mappings);
  for (let lineIndex = 0; lineIndex < decoded.length; lineIndex++) {
    const lineStart = oldLineStarts[lineIndex];
    if (lineStart === undefined) break;
    for (const segment of decoded[lineIndex]) {
      const offset = lineStart + segment[0];
      const applied = lastAtMost(ends, offset) + 1;
      if (applied < sorted.length && sorted[applied].start < offset) continue;
      const newOffset = offset + shifts[applied];
      const newLine = lastAtMost(newLineStarts, newOffset);
      const moved = [...segment] as SourceMapSegment;
      moved[0] = newOffset - newLineStarts[newLine];
      mappings[newLine].push(moved);
    }
  }

  // magic-string's SourceMap stores `sources` and `sourcesContent` as given and
  // serializes them with JSON.stringify, so `null` entries pass through
  // unchanged; its types only declare the string case.
  const result: SourceMap & { ignoreList?: number[] } = new SourceMap({
    file: map.file ?? "",
    sources: map.sources as string[],
    sourcesContent: (map.sourcesContent ?? undefined) as string[] | undefined,
    names: map.names,
    mappings,
    ...(map.x_google_ignoreList ? { x_google_ignoreList: map.x_google_ignoreList } : {}),
  });
  // magic-string has no `ignoreList` field (only the deprecated
  // x_google_ignoreList), so carry the standard one over by hand.
  if (map.ignoreList) result.ignoreList = map.ignoreList;
  if (map.debugId) result.debugId = map.debugId;
  return result;
}
