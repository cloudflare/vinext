// Reads the arguments of a console.error call the way Next.js's dev overlay
// does, so the App Router overlay can show a console error with the message
// the console printed.
//
// Ported from Next.js: packages/next/src/client/lib/console.ts
// https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/client/lib/console.ts

function formatObject(arg: unknown, depth: number): string {
  switch (typeof arg) {
    case "object": {
      if (arg === null) return "null";
      if (Array.isArray(arg)) {
        let result = "[";
        if (depth < 1) {
          for (let i = 0; i < arg.length; i++) {
            if (result !== "[") result += ",";
            if (Object.prototype.hasOwnProperty.call(arg, i)) {
              result += formatObject(arg[i], depth + 1);
            }
          }
        } else {
          result += arg.length > 0 ? "..." : "";
        }
        return result + "]";
      }
      if (arg instanceof Error) return String(arg);
      const keys = Object.keys(arg);
      let result = "{";
      if (depth < 1) {
        for (const key of keys) {
          const desc = Object.getOwnPropertyDescriptor(arg, key);
          if (desc && !desc.get && !desc.set) {
            // Next.js reads the descriptor of the literal key 'key' here, so
            // its loop never prints an entry and needs no separator. Reading
            // each entry's own descriptor does, as the console prints them.
            if (result !== "{") result += ", ";
            const jsonKey = JSON.stringify(key);
            result += jsonKey !== `"${key}"` ? `${jsonKey}: ` : `${key}: `;
            result += formatObject(desc.value, depth + 1);
          }
        }
      } else {
        result += keys.length > 0 ? "..." : "";
      }
      return result + "}";
    }
    case "string":
      return JSON.stringify(arg);
    case "bigint":
    case "boolean":
    case "function":
    case "number":
    case "symbol":
    case "undefined":
      return String(arg);
  }
}

/**
 * The message a console.error call prints: its format string with `%s`,
 * `%o`, `%d` and `%f` substituted and `%c` styling dropped, then the
 * remaining arguments. React's hydration warnings pass their component diff
 * through `%s`, so the diff ends up in the message.
 */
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
      case "c":
        result = startQuote ? `${result}]` : `[${result}`;
        startQuote = !startQuote;
        idx++;
        break;
      case "O":
      case "o":
        result += formatObject(args[idx++], 0);
        break;
      case "d":
      case "i":
        result += parseInt(String(args[idx++]), 10);
        break;
      case "f":
        result += parseFloat(String(args[idx++]));
        break;
      case "s":
        result += String(args[idx++]);
        break;
      default:
        result += "%" + code;
    }
  }
  for (; idx < args.length; idx++) {
    result += (idx > 0 ? " " : "") + formatObject(args[idx], 0);
  }
  return result;
}

/**
 * A server log React replays in the browser carries its environment badge
 * (" Server ", " Prerender ") in its first arguments, and the logged error,
 * if any, after them:
 * `["%c%s%c%o\n\n%s\n\n%s\n", badgeStyle, " Server ", "", error, ...]`.
 * https://github.com/facebook/react/blob/65a56d0e99261481c721334a3ec4561d173594cd/packages/react-devtools-shared/src/backend/flight/renderer.js#L88-L93
 */
export function parseConsoleArgs(args: readonly unknown[]): {
  environmentName: string | null;
  error: Error | null;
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
      error: maybeError instanceof Error ? maybeError : null,
    };
  }
  return { environmentName: null, error: null };
}
