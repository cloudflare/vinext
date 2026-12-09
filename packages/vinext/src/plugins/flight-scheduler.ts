/**
 * Routes React Flight's own macrotask scheduling through vinext's scheduler
 * hook (shims/internal/flight-scheduler.ts), so a stage runner can drain a
 * render's Flight work exactly instead of waiting for it to go quiet.
 *
 * Every Flight server build (edge and Node, production and development, the
 * copy plugin-rsc vendors and react-server-dom-webpack's own) schedules a
 * pinged task's work in `pingTask` and a flush in `enqueueFlush`, each with
 * one `setTimeout(fn, 0)` (edge) or `setImmediate(fn)` (Node) call
 * (react-server-dom-webpack-server.edge.production.js, 19.3.1, lines 1317 and
 * 2339). Only those two calls are rewritten, to
 * `__vinext_scheduleFlightWork(setTimeout, fn, 0)`, which calls the hook with
 * the original scheduler; a user's timer is never touched.
 *
 * The functions are found by name and their bodies by brace matching, which
 * holds for React's published builds, minified production and indented
 * development alike, as React keeps these names. A Flight server build where
 * either function, or its single scheduling call, isn't found fails the build:
 * staged byte counts would silently go wrong otherwise.
 *
 * Applied as a Vite transform (builds, and dev modules Vite serves) and as a
 * dependency optimizer plugin (dev, where the RSC environment pre-bundles
 * `react-server-dom-webpack/server.edge`).
 */
import type { Plugin } from "vite";

/** A Flight server build, wherever it's installed. */
export const FLIGHT_SERVER_BUILD_RE =
  /[\\/]react-server-dom-[a-z]+-server\.(?:edge|node)\.(?:production|development)(?:\.min)?\.js(?:\?.*)?$/;

const SCHEDULING_FUNCTIONS = ["pingTask", "enqueueFlush"] as const;
const SCHEDULER_CALL_RE = /\b(setTimeout|setImmediate)\s*\(/g;
const HOOK_FUNCTION = "__vinext_scheduleFlightWork";

const HOOK_PRELUDE =
  `function ${HOOK_FUNCTION}(schedule) {` +
  `var args = Array.prototype.slice.call(arguments, 1);` +
  `var hook = globalThis[Symbol.for("vinext.flightScheduler")];` +
  `return typeof hook === "function" ? hook.apply(null, arguments) : schedule.apply(globalThis, args);` +
  `}` +
  `globalThis[Symbol.for("vinext.flightScheduler.patchedBuilds")] = ` +
  `(globalThis[Symbol.for("vinext.flightScheduler.patchedBuilds")] || 0) + 1;\n`;

/** The index just past the string, template or comment starting at `index`, or -1. */
function skipLiteral(code: string, index: number): number {
  const char = code[index];
  if (char === "/" && code[index + 1] === "/") {
    const end = code.indexOf("\n", index);
    return end === -1 ? code.length : end;
  }
  if (char === "/" && code[index + 1] === "*") {
    const end = code.indexOf("*/", index + 2);
    return end === -1 ? code.length : end + 2;
  }
  if (char === '"' || char === "'" || char === "`") {
    for (let i = index + 1; i < code.length; i++) {
      if (code[i] === "\\") {
        i++;
        continue;
      }
      if (code[i] === char) return i + 1;
    }
    return code.length;
  }
  return -1;
}

/** The [start, end) of the body of `function name(...) { ... }`, or null. */
function findFunctionBody(code: string, name: string): [number, number] | null {
  const declaration = new RegExp(`\\bfunction\\s+${name}\\s*\\(`, "g");
  const matches = [...code.matchAll(declaration)];
  if (matches.length !== 1) return null;
  let index = code.indexOf(")", matches[0]!.index + matches[0]![0].length);
  if (index === -1) return null;
  index = code.indexOf("{", index);
  if (index === -1) return null;
  const start = index + 1;
  let depth = 1;
  for (let i = start; i < code.length; i++) {
    const skipped = skipLiteral(code, i);
    if (skipped !== -1) {
      i = skipped - 1;
      continue;
    }
    if (code[i] === "{") depth++;
    else if (code[i] === "}" && --depth === 0) return [start, i];
  }
  return null;
}

/**
 * Rewrite a Flight server build's two scheduling calls. Returns null for any
 * other module, and throws for a Flight server build it can't rewrite.
 */
export function rewriteFlightServerScheduling(code: string, id: string): string | null {
  if (!FLIGHT_SERVER_BUILD_RE.test(id)) return null;
  if (code.includes(HOOK_FUNCTION)) return null;

  const edits: Array<{ index: number; length: number; scheduler: string }> = [];
  for (const name of SCHEDULING_FUNCTIONS) {
    const body = findFunctionBody(code, name);
    if (!body) {
      throw new Error(
        `[vinext] vinext:flight-scheduler: React Flight's \`${name}\` was not found in ${id}. ` +
          "Staged prerenders need it to schedule Flight's work; this React version is not supported.",
      );
    }
    const calls = [...code.slice(body[0], body[1]).matchAll(SCHEDULER_CALL_RE)];
    if (calls.length !== 1) {
      throw new Error(
        `[vinext] vinext:flight-scheduler: expected one setTimeout/setImmediate call in React Flight's \`${name}\` in ${id}, found ${calls.length}. ` +
          "This React version is not supported.",
      );
    }
    const call = calls[0]!;
    edits.push({ index: body[0] + call.index, length: call[0].length, scheduler: call[1]! });
  }

  let output = code;
  for (const edit of edits.sort((a, b) => b.index - a.index)) {
    output =
      output.slice(0, edit.index) +
      `${HOOK_FUNCTION}(${edit.scheduler}, ` +
      output.slice(edit.index + edit.length);
  }
  // After a leading "use strict" directive, so it stays one.
  const directive = /^(\s*(?:\/\*[\s\S]*?\*\/\s*|\/\/[^\n]*\n\s*)*)(["']use strict["'];?)/.exec(
    output,
  );
  if (directive) {
    const at = directive[0].length;
    return `${output.slice(0, at)}\n${HOOK_PRELUDE}${output.slice(at)}`;
  }
  return HOOK_PRELUDE + output;
}

/** For the dependency optimizer's Rolldown pipeline. */
export const flightSchedulerOptimizeDepsPlugin = {
  name: "vinext:flight-scheduler",
  transform(code: string, id: string) {
    const rewritten = rewriteFlightServerScheduling(code, id);
    return rewritten === null ? null : { code: rewritten, map: null };
  },
};

export function createFlightSchedulerPlugin(): Plugin {
  return {
    name: "vinext:flight-scheduler",
    enforce: "pre",
    transform: {
      filter: { id: FLIGHT_SERVER_BUILD_RE },
      handler(code, id) {
        if (this.environment?.config.consumer === "client") return null;
        const rewritten = rewriteFlightServerScheduling(code, id);
        return rewritten === null ? null : { code: rewritten, map: null };
      },
    },
  };
}
