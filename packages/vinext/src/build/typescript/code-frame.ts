import { styleText } from "node:util";

const LINES_ABOVE = 2;
const LINES_BELOW = 3;

/**
 * The code frame `next build` prints under a type error: the lines around
 * `line`, the error line marked with `>` and its column with `^`.
 *
 * Next.js renders it with its native `codeFrameColumns` binding
 * (packages/next/src/shared/lib/errors/code-frame.ts), which keeps the layout
 * of `@babel/code-frame`'s `codeFrameColumns` (2 lines above, 3 below, a
 * ` N |` gutter). vinext has no native bindings, so it renders the same layout
 * here, without syntax highlighting.
 *
 * `line` and `column` are 1-based.
 */
export function codeFrameColumns(
  source: string,
  location: { line: number; column: number },
  options: { color: boolean },
): string | undefined {
  const lines = source.split(/\r\n|[\n\r\u2028\u2029]/);
  if (location.line < 1 || location.line > lines.length) return undefined;
  const paint = (format: Parameters<typeof styleText>[0], text: string) =>
    options.color ? styleText(format, text, { validateStream: false }) : text;

  const start = Math.max(location.line - (LINES_ABOVE + 1), 0);
  const end = Math.min(lines.length, location.line + LINES_BELOW);
  const numberMaxWidth = String(end).length;

  return lines
    .slice(start, end)
    .map((content, index) => {
      const number = start + 1 + index;
      const paddedNumber = ` ${number}`.slice(-numberMaxWidth);
      const gutter = ` ${paddedNumber} |`;
      const text = content.length > 0 ? ` ${content}` : "";
      if (number !== location.line) return ` ${paint("gray", gutter)}${text}`;
      // Keep tabs so the caret lines up under tab-indented code.
      const markerSpacing = content
        .slice(0, Math.max(location.column - 1, 0))
        .replace(/[^\t]/g, " ");
      const markerLine = `\n ${paint("gray", gutter.replace(/\d/g, " "))} ${markerSpacing}${paint(["red", "bold"], "^")}`;
      return `${paint(["red", "bold"], ">")}${paint("gray", gutter)}${text}${markerLine}`;
    })
    .join("\n");
}
