/**
 * Percent-encode the characters a path segment must not carry decoded: `/`,
 * `#`, `?` and `\`. A decoded `\` is a path separator on Windows, so leaving it
 * would let a param climb out of its segment (`..\..`) once the segment
 * becomes part of a file path. With `escapeEncoded`, their encoded forms are
 * escaped too, so a segment decoded once can't be decoded into a delimiter
 * later.
 *
 * Ported from Next.js 16.4.6:
 * packages/next/src/shared/lib/router/utils/escape-path-delimiters.ts
 */
export function escapePathDelimiters(segment: string, escapeEncoded?: boolean): string {
  return segment.replace(
    new RegExp(`([/#?\\\\]${escapeEncoded ? "|%(2f|23|3f|5c)" : ""})`, "gi"),
    (char: string) => encodeURIComponent(char),
  );
}
