/**
 * Dimmed console output for work that repeats or validates a render, as
 * `next dev` prints the logs of its shell validation's HTML prerenders: a
 * Client Component that logs while the validation replays its page prints
 * dimmed, so it doesn't read as a second request. A log after a prerender
 * aborted (its work unit's render signal) prints dimmed too.
 *
 * The console methods are patched once, on first use, in Node.js only (where
 * Next.js patches them when its server starts).
 *
 * Ported from Next.js 16.4.6:
 * packages/next/src/server/node-environment-extensions/console-dim.external.tsx
 * and server/app-render/console-async-storage.external.ts. Next.js also reads
 * React's `cacheSignal()` and can hide aborted logs
 * (`experimental.hideLogsAfterAbort`); vinext reads the work unit's render
 * signal, which Next.js falls back to, and always dims.
 */
import { getOrCreateAls } from "vinext/shims/internal/als-registry";
import { workUnitAsyncStorage } from "vinext/shims/internal/work-unit-async-storage";
import { dim, isColorSupported } from "../utils/picocolors.js";

type ConsoleStore = { readonly dim: boolean };

const consoleAsyncStorage = getOrCreateAls<ConsoleStore>("vinext.console.als");

const DIMMED_STORE: ConsoleStore = { dim: true };

type InterceptableConsoleMethod =
  | "error"
  | "assert"
  | "debug"
  | "dir"
  | "dirxml"
  | "group"
  | "groupCollapsed"
  | "groupEnd"
  | "info"
  | "log"
  | "table"
  | "trace"
  | "warn";

const INTERCEPTED_METHODS: readonly InterceptableConsoleMethod[] = [
  "error",
  "assert",
  "debug",
  "dir",
  "dirxml",
  "group",
  "groupCollapsed",
  "groupEnd",
  "info",
  "log",
  "table",
  "trace",
  "warn",
];

// 50% opacity for dimmed text, for consoles that read `%c` (the browser's).
const dimStyle = "color: color(from currentColor xyz x y z / 0.5);";
// The badge React prints before a replayed Server Component log.
const reactBadgeFormat = "\x1b[0m\x1b[7m%c%s\x1b[0m%c ";

/** The arguments as one dimmed format string, as Next.js's `dimmedConsoleArgs`. */
export function dimmedConsoleArgs(...inputArgs: unknown[]): unknown[] {
  if (!isColorSupported) return inputArgs;

  const newArgs = inputArgs.slice(0);
  let template = "";
  let argumentsPointer = 0;
  if (typeof inputArgs[0] === "string") {
    const originalTemplateString = inputArgs[0];
    // The original template is folded into the new one.
    newArgs.splice(argumentsPointer, 1);
    argumentsPointer += 1;

    let i = 0;
    if (originalTemplateString.startsWith(reactBadgeFormat)) {
      i = reactBadgeFormat.length;
      // The badge's style, text and reset style.
      argumentsPointer += 3;
      template += reactBadgeFormat;
      // The badge resets styles, so the dimming is applied again after it.
      template += "\x1b[2m%c";
      newArgs.splice(argumentsPointer - 1, 0, dimStyle);
      newArgs[0] += `;${dimStyle}`;
    }

    for (; i < originalTemplateString.length; i++) {
      const currentChar = originalTemplateString[i];
      if (currentChar !== "%") {
        template += currentChar;
        continue;
      }
      const nextChar = originalTemplateString[i + 1];
      ++i;
      switch (nextChar) {
        case "f":
        case "O":
        case "o":
        case "d":
        case "s":
        case "i":
        case "c":
          ++argumentsPointer;
          template += `%${nextChar}`;
          break;
        default:
          template += `%${nextChar}`;
      }
    }
  }

  for (; argumentsPointer < inputArgs.length; ++argumentsPointer) {
    const arg = inputArgs[argumentsPointer];
    if (argumentsPointer > 0) template += " ";
    switch (typeof arg) {
      case "number":
        // Next.js's `arg % 0` is NaN, never truthy, so a number prints with %d.
        template += "%d";
        break;
      case "object":
        template += "%O";
        break;
      case "bigint":
      case "boolean":
      case "function":
      case "string":
      case "symbol":
      case "undefined":
        template += "%s";
    }
  }

  template += "\x1b[22m";

  return [dim(`%c${template}`), dimStyle, ...newArgs];
}

function getNodeInspectorUrl(): string | undefined {
  const getBuiltinModule = (
    globalThis.process as unknown as { getBuiltinModule?: (id: string) => unknown } | undefined
  )?.getBuiltinModule;
  if (typeof getBuiltinModule !== "function") return undefined;
  const inspector = getBuiltinModule("node:inspector") as { url(): string | undefined } | undefined;
  return inspector?.url();
}

function convertToDimmedArgs(methodName: InterceptableConsoleMethod, args: unknown[]): unknown[] {
  // With the inspector open, a format string would defeat its collapsible
  // objects and linked stacks.
  if (getNodeInspectorUrl() !== undefined) return args;
  switch (methodName) {
    case "dir":
    case "dirxml":
    case "group":
    case "groupCollapsed":
    case "groupEnd":
    case "table":
      // These take no format string.
      return args;
    case "assert":
      // assert's format string is its second argument.
      return [args[0], ...dimmedConsoleArgs(args[1], ...args.slice(2))];
    case "error":
    case "debug":
    case "info":
    case "log":
    case "trace":
    case "warn":
      return dimmedConsoleArgs(args[0], ...args.slice(1));
  }
}

function applyWithDimming(
  console: Console,
  consoleStore: ConsoleStore | undefined,
  method: (...args: unknown[]) => unknown,
  methodName: InterceptableConsoleMethod,
  args: unknown[],
): unknown {
  const dimmedArgs = convertToDimmedArgs(methodName, args);
  // Inside the dimmed store, so a console method that calls another (trace
  // calls error) doesn't dim its output twice.
  return consoleStore?.dim === true
    ? method.apply(console, dimmedArgs)
    : consoleAsyncStorage.run(DIMMED_STORE, () => method.apply(console, dimmedArgs));
}

function isRenderAborted(): boolean {
  const workUnitStore = workUnitAsyncStorage.getStore();
  switch (workUnitStore?.type) {
    case "prerender":
    case "prerender-runtime":
    case "prerender-client":
      return workUnitStore.renderSignal.aborted;
    case "request":
    case "cache":
    case "private-cache":
    case "unstable-cache":
    case "generate-static-params":
    case "prerender-legacy":
    case undefined:
      return false;
  }
}

function patchConsoleMethod(methodName: InterceptableConsoleMethod): void {
  const descriptor = Object.getOwnPropertyDescriptor(console, methodName);
  if (
    !descriptor ||
    !(descriptor.configurable || descriptor.writable) ||
    typeof descriptor.value !== "function"
  ) {
    return;
  }
  const originalMethod = descriptor.value as (...args: unknown[]) => unknown;
  const originalName = Object.getOwnPropertyDescriptor(originalMethod, "name");
  const wrapperMethod = function (this: Console, ...args: unknown[]): unknown {
    const consoleStore = consoleAsyncStorage.getStore();
    if (consoleStore?.dim === true || isRenderAborted()) {
      return applyWithDimming(this, consoleStore, originalMethod, methodName, args);
    }
    return originalMethod.apply(this, args);
  };
  if (originalName) Object.defineProperty(wrapperMethod, "name", originalName);
  Object.defineProperty(console, methodName, { value: wrapperMethod });
}

const INSTALLED_KEY = Symbol.for("vinext.console-dim.installed");

function isNodeRuntime(): boolean {
  if (typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers") {
    return false;
  }
  return typeof process !== "undefined" && typeof process.versions?.node === "string";
}

/** Patch the console methods once per process, in Node.js only. */
export function installConsoleDim(): void {
  const globals = globalThis as unknown as Record<symbol, boolean | undefined>;
  if (globals[INSTALLED_KEY] || !isNodeRuntime()) return;
  globals[INSTALLED_KEY] = true;
  for (const methodName of INTERCEPTED_METHODS) patchConsoleMethod(methodName);
}

/**
 * Run `fn` with its console output dimmed. What its caller logs after it
 * settles isn't: the errors a validation finds are its result, which Next.js
 * logs outside its console store (app-render.tsx:6567).
 */
export function runWithDimmedConsole<T>(fn: () => T): T {
  installConsoleDim();
  return consoleAsyncStorage.run(DIMMED_STORE, fn);
}
