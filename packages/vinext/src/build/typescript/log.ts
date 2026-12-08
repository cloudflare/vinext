import { styleText } from "node:util";

type StyleFormat = Parameters<typeof styleText>[0];

/**
 * Where the TypeScript setup and check print. Next.js prints through
 * `build/output/log.ts` with picocolors; a worker thread has no terminal of its
 * own, so the main thread decides whether to color and the worker forwards
 * each line to it (see type-check-worker.ts).
 */
export type TypeCheckLog = {
  color: boolean;
  /** `Log.info`: two-space prefix, stdout. */
  info(text: string): void;
  /** `Log.warn`: a yellow `⚠` prefix, stderr. */
  warn(text: string): void;
  /** `console.log` without a prefix. */
  log(text: string): void;
  /** `console.error` without a prefix. */
  error(text: string): void;
};

export function paint(color: boolean, format: StyleFormat, text: string): string {
  return color ? styleText(format, text, { validateStream: false }) : text;
}

export function shouldColor(stream: NodeJS.WriteStream): boolean {
  // styleText's own stream check: TTY, NO_COLOR, FORCE_COLOR, NODE_DISABLE_COLORS.
  return styleText("bold", "x", { stream }) !== "x";
}

/** The lines `Log.info(text)` and `Log.warn(text)` print (build/output/log.ts). */
export function formatInfo(text: string): string {
  // Log.info('') prints an empty line, without the prefix.
  return text === "" ? "" : `  ${text}`;
}

export function formatWarn(color: boolean, text: string): string {
  return `${paint(color, ["yellow", "bold"], "⚠")} ${text}`;
}

export function createConsoleLog(): TypeCheckLog {
  return {
    color: shouldColor(process.stderr),
    info: (text) => console.log(formatInfo(text)),
    warn: (text) => console.warn(formatWarn(shouldColor(process.stderr), text)),
    log: (text) => console.log(text),
    error: (text) => console.error(text),
  };
}
