/**
 * Prints an error thrown by user code during the build the way Next.js prints
 * it: the message, the stack's frames that belong to the app, and a code
 * frame for the first of them.
 *
 * Next.js source-maps the stack and leaves framework frames out as
 * ignore-listed (server/patch-error-inspect.ts:437-551 `parseAndSourceMap`,
 * frames named by `frameToString` at :127-158, relative to the working
 * directory), then appends the code frame of the first frame it kept
 * (next-devtools/server/shared.ts:73-105 `getOriginalCodeFrame`, rendered by
 * the native `codeFrameColumns`, a port of @babel/code-frame).
 *
 * The stack comes source-mapped already: the prerender server runs with
 * Node.js source maps enabled when `enablePrerenderSourceMaps` is on.
 */
import fs from "node:fs";
import path from "pathslash";
import { fileURLToPath } from "node:url";

type StackFrame = { methodName: string | null; file: string; line: number; column: number };

// `    at name (file:line:column)` or `    at file:line:column`.
const STACK_FRAME_RE = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/;

function parseStackFrames(stack: string): { header: string; frames: StackFrame[] } {
  const lines = stack.split("\n");
  const firstFrame = lines.findIndex((line) => STACK_FRAME_RE.test(line));
  const header = (firstFrame === -1 ? lines : lines.slice(0, firstFrame)).join("\n");
  const frames: StackFrame[] = [];
  if (firstFrame !== -1) {
    for (const line of lines.slice(firstFrame)) {
      const match = STACK_FRAME_RE.exec(line);
      if (!match) continue;
      frames.push({
        methodName: match[1] ?? null,
        file: match[2],
        line: Number(match[3]),
        column: Number(match[4]),
      });
    }
  }
  return { header, frames };
}

function toFilePath(file: string): string | null {
  if (file.startsWith("file://")) {
    try {
      return fileURLToPath(file);
    } catch {
      return null;
    }
  }
  return path.isAbsolute(file) ? file : null;
}

/** An app frame: a file on disk outside `node_modules`, like Next.js's not ignore-listed ones. */
function isAppFrame(frame: StackFrame): boolean {
  const filePath = toFilePath(frame.file);
  return filePath !== null && !filePath.split("/").includes("node_modules");
}

function frameToString(frame: StackFrame, cwd: string): string {
  const filePath = toFilePath(frame.file);
  const location = `${filePath === null ? frame.file : path.relative(cwd, filePath)}:${frame.line}:${frame.column}`;
  return frame.methodName ? `    at ${frame.methodName} (${location})` : `    at ${location}`;
}

/**
 * @babel/code-frame's `codeFrameColumns` without colors: two lines above the
 * location, three below, a `>` on its line and a `^` under its column.
 */
export function renderCodeFrame(source: string, line: number, column: number): string {
  const lines = source.split(/\r\n|[\n\r\u2028\u2029]/);
  const start = Math.max(line - 3, 0);
  const end = Math.min(lines.length, line + 3);
  const numberMaxWidth = String(end).length;
  const rendered: string[] = [];
  for (let index = start; index < end; index++) {
    const number = index + 1;
    const text = lines[index];
    const gutter = ` ${` ${number}`.slice(-numberMaxWidth)} |`;
    const code = text.length > 0 ? ` ${text}` : "";
    if (number !== line) {
      rendered.push(` ${gutter}${code}`);
      continue;
    }
    const markerSpacing = text.slice(0, Math.max(column - 1, 0)).replace(/[^\t]/g, " ");
    rendered.push(`>${gutter}${code}\n ${gutter.replace(/\d/g, " ")} ${markerSpacing}^`);
  }
  return rendered.join("\n");
}

/**
 * The text Next.js prints for `stack`: its header, its app frames, and the
 * code frame of the first one whose source is readable.
 */
export function formatUserErrorStack(
  stack: string,
  options: { cwd?: string; readSource?: (filePath: string) => string | null } = {},
): string {
  const cwd = options.cwd ?? process.cwd();
  const readSource =
    options.readSource ??
    ((filePath: string) => {
      try {
        return fs.readFileSync(filePath, "utf8");
      } catch {
        return null;
      }
    });
  const { header, frames } = parseStackFrames(stack);
  const appFrames = frames.filter(isAppFrame);
  let text = header;
  for (const frame of appFrames) text += `\n${frameToString(frame, cwd)}`;
  if (appFrames.length === 0 && frames.length > 0) text += "\n    at ignore-listed frames";
  const first = appFrames[0];
  const source = first ? readSource(toFilePath(first.file)!) : null;
  if (first && source !== null) text += `\n${renderCodeFrame(source, first.line, first.column)}`;
  return text;
}
