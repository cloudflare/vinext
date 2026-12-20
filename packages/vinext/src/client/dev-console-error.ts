// Helpers for the dev overlay's console.error channel, ported from Next.js:
//   packages/next/src/client/lib/console.ts (formatConsoleArgs, parseConsoleArgs)
//   packages/next/src/lib/is-error.ts (isError)
//   packages/next/src/next-devtools/userspace/app/errors/intercept-console-error.ts
//     (which argument holds the logged error)
//
// React 19 reports some problems only through console.error, never through a
// root callback or a global event: an attribute-only hydration mismatch is
// one. Next.js's App Router shows every browser console.error in its dev
// overlay as a "Console Error", and so does vinext's.

import * as ReactModule from "react";

export type ErrorLike = { name: unknown; message: unknown; stack?: unknown };

// Next.js lib/is-error.ts: anything with a name and a message counts.
export function isError(value: unknown): value is ErrorLike {
  return typeof value === "object" && value !== null && "name" in value && "message" in value;
}

function formatObject(arg: unknown, depth: number): string {
  switch (typeof arg) {
    case "object": {
      if (arg === null) {
        return "null";
      } else if (Array.isArray(arg)) {
        let result = "[";
        if (depth < 1) {
          for (let i = 0; i < arg.length; i++) {
            if (result !== "[") {
              result += ",";
            }
            if (Object.prototype.hasOwnProperty.call(arg, i)) {
              result += formatObject(arg[i], depth + 1);
            }
          }
        } else {
          result += arg.length > 0 ? "..." : "";
        }
        result += "]";
        return result;
      } else if (arg instanceof Error) {
        return arg + "";
      } else {
        const keys = Object.keys(arg);
        let result = "{";
        if (depth < 1) {
          for (let i = 0; i < keys.length; i++) {
            const key = keys[i]!;
            // Reads the descriptor of `"key"`, not of `key`, exactly as Next.js
            // canary does, so the overlay text matches Next.js's.
            const desc = Object.getOwnPropertyDescriptor(arg, "key");
            if (desc && !desc.get && !desc.set) {
              const jsonKey = JSON.stringify(key);
              if (jsonKey !== '"' + key + '"') {
                result += jsonKey + ": ";
              } else {
                result += key + ": ";
              }
              result += formatObject(desc.value, depth + 1);
            }
          }
        } else {
          result += keys.length > 0 ? "..." : "";
        }
        result += "}";
        return result;
      }
    }
    case "string":
      return JSON.stringify(arg);
    case "number":
    case "bigint":
    case "boolean":
    case "symbol":
    case "undefined":
    case "function":
    default:
      return String(arg);
  }
}

// Formats console.error's variadic arguments the way the browser console
// does, substituting %s, %o, %d, %f and %c, so a React warning keeps its
// message, its docs link and its component diff.
export function formatConsoleArgs(args: readonly unknown[]): string {
  let message: string;
  let idx: number;
  if (typeof args[0] === "string") {
    message = args[0];
    idx = 1;
  } else {
    message = "";
    idx = 0;
  }
  let result = "";
  let startQuote = false;
  for (let i = 0; i < message.length; ++i) {
    const char = message[i];
    if (char !== "%" || i === message.length - 1 || idx >= args.length) {
      result += char;
      continue;
    }

    const code = message[++i];
    switch (code) {
      case "c": {
        result = startQuote ? `${result}]` : `[${result}`;
        startQuote = !startQuote;
        idx++;
        break;
      }
      case "O":
      case "o": {
        result += formatObject(args[idx++], 0);
        break;
      }
      case "d":
      case "i": {
        result += parseInt(String(args[idx++]), 10);
        break;
      }
      case "f": {
        result += parseFloat(String(args[idx++]));
        break;
      }
      case "s": {
        result += String(args[idx++]);
        break;
      }
      default:
        result += "%" + code;
    }
  }

  for (; idx < args.length; idx++) {
    result += (idx > 0 ? " " : "") + formatObject(args[idx], 0);
  }

  return result;
}

// React replays server logs in the browser as
// ["%c%s%c%o\n\n%s\n\n%s\n", "<badge style>", " Server ", "", Error, ...].
export function parseConsoleArgs(args: readonly unknown[]): {
  environmentName: string | null;
  error: ErrorLike | null;
} {
  if (
    args.length > 3 &&
    typeof args[0] === "string" &&
    args[0].startsWith("%c%s%c") &&
    typeof args[1] === "string" &&
    typeof args[2] === "string" &&
    typeof args[3] === "string"
  ) {
    const maybeError = args[4];
    return {
      environmentName: args[2].trim(),
      error: isError(maybeError) ? maybeError : null,
    };
  }
  return { environmentName: null, error: null };
}

// The value a console.error call logged as its error: a replayed server
// error, an Error passed first, or else the second argument, where React's
// own error logging puts it.
export function getConsoleErrorValue(args: readonly unknown[]): unknown {
  const { error: replayedError } = parseConsoleArgs(args);
  if (replayedError) return replayedError;
  if (isError(args[0])) return args[0];
  return args[1];
}

// React's owner stack (the components that rendered the one logging),
// available in development builds of React 19 while React is rendering or
// running an effect. Next.js appends it to the error's own stack.
function captureOwnerStack(): string | null {
  const capture = (ReactModule as { captureOwnerStack?: () => string | null }).captureOwnerStack;
  if (typeof capture !== "function") return null;
  try {
    return capture();
  } catch {
    // captureOwnerStack only reads React's dev-only owner state; failing to
    // read it just leaves the overlay without the owner frames.
    return null;
  }
}

// Ported from Next.js's stitched-error.ts (setOwnerStackIfAvailable): the
// owner stack each logged or thrown error got. A later report of the same
// error made outside React's render, where captureOwnerStack() returns null,
// keeps the one captured first, and a captured stack is never replaced by null.
const ownerStacks = new WeakMap<object, string | null>();

export function captureErrorOwnerStack(error: object | null): string | null {
  const ownerStack = captureOwnerStack();
  if (!error) return ownerStack;
  if (ownerStack || !ownerStacks.has(error)) ownerStacks.set(error, ownerStack);
  return ownerStacks.get(error) ?? null;
}

// The default `String(error)`, which also heads its V8 stack: Error.prototype.
// toString leaves out the ": " when the name or the message is empty.
function errorHeader(error: { name: string; message: string }): string {
  if (!error.message) return error.name;
  if (!error.name) return error.message;
  return `${error.name}: ${error.message}`;
}

// `'' + error`, as Next.js's mergeErrorEvent compares, so an error's own
// toString() (or Symbol.toPrimitive, with its "default" hint) counts. A value
// whose toString() throws (an object without a prototype) falls back to the
// default Error header.
export function errorToString(error: ErrorLike): string {
  try {
    // Concatenation, not String(): Symbol.toPrimitive gets the "default" hint.
    return "" + (error as unknown as string);
  } catch {
    return errorHeader({ name: String(error.name), message: String(error.message) });
  }
}

// A V8 frame ("    at fn (file:1:2)") or a Firefox/Safari one ("fn@file:1:2").
const STACK_FRAME_LINE = /^\s*at |@.+:\d+:\d+$/;

// The stack the overlay shows for a console error: the error's header line,
// its own frames and then React's owner stack. A message spanning several
// lines (a hydration diff) is left out of the stack, so its lines are not
// read as frames; the overlay shows the whole message above the stack.
export function createConsoleErrorStack(
  error: { name: string; message: string; stack: string | undefined },
  ownerStack: string | null,
): string | undefined {
  const header = errorHeader(error);
  const firstLine = header.split("\n", 1)[0]!;
  let frames = "";
  if (error.stack) {
    // Only the whole header counts: a stale one that merely starts with it
    // (the message was shortened since) is read for its frames below.
    if (error.stack === header || error.stack.startsWith(`${header}\n`)) {
      frames = error.stack.slice(header.length);
    } else {
      // A stack without the current header: a Firefox or Safari stack, which
      // has none, or a V8 stack captured before the message or name changed.
      // Only its frames are kept, so an old header isn't read as a frame.
      const lines = error.stack.split("\n");
      const firstFrame = lines.findIndex((line) => STACK_FRAME_LINE.test(line));
      frames = firstFrame === -1 ? "" : `\n${lines.slice(firstFrame).join("\n")}`;
    }
  }
  frames = frames.replace(/\n+$/, "");
  // A stack with no frame (Error.stackTraceLimit = 0 leaves only its header)
  // shows none, so its header line isn't read as a frame.
  if (!frames && !ownerStack) return undefined;
  return `${firstLine}${frames}${ownerStack ?? ""}`;
}

// Ported from Next.js's dev-overlay/shared.ts: React calls user code below a
// special bottom frame, and the frames under it differ when StrictMode runs
// the same code again. The stack above it is the same for the same call site.
const REACT_ERROR_STACK_BOTTOM_FRAME_REGEX =
  /\s+(at Object\.react_stack_bottom_frame.*)|(react_stack_bottom_frame@.*)|(at react-stack-bottom-frame.*)|(react-stack-bottom-frame@.*)/;

export function getStackIgnoringStrictMode(stack: string | undefined): string | undefined {
  return stack?.split(REACT_ERROR_STACK_BOTTOM_FRAME_REGEX)[0];
}

// What makes two reports the same issue, as in Next.js's
// pushErrorFilterDuplicates: the same `'' + error` (errorToString), the same
// stack (ignoring the frames StrictMode changes) and the same owner stack.
export function createConsoleErrorDedupeKey(
  errorString: string,
  ownStack: string | undefined,
  ownerStack: string | null,
): string {
  return JSON.stringify([errorString, getStackIgnoringStrictMode(ownStack) ?? null, ownerStack]);
}

// React's replayed server logs format as "[ Server ] message"; the overlay
// shows the environment as a label instead, as Next.js does.
export function stripEnvironmentPrefix(message: string, environmentName: string | null): string {
  const prefix = environmentName ? `[ ${environmentName} ] ` : "";
  return prefix && message.startsWith(prefix) ? message.slice(prefix.length) : message;
}
