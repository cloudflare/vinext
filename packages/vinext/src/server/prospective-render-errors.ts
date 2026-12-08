import {
  isBailoutToCSRError,
  isDynamicServerError,
  isNextRouterError,
} from "vinext/shims/navigation-errors";
import { patternToNextFormat } from "../routing/route-validation.js";

/**
 * Whether a prospective render prints what it throws. Like Next.js, its errors
 * are normally ignored, since the final render runs the route again and
 * reports its own; build debugging (`NEXT_DEBUG_BUILD`, or verbose logging)
 * prints them.
 *
 * Ported from Next.js 16.4.6: packages/next/src/server/app-render/app-render.tsx
 * (9395-9408) and server/route-modules/app-route/module.ts (614-623).
 */
export function shouldPrintProspectiveRenderErrors(): boolean {
  return Boolean(process.env.NEXT_DEBUG_BUILD || process.env.__NEXT_VERBOSE_LOGGING);
}

/**
 * Prints a value a prospective render threw for `route` (a vinext pattern or
 * a Next.js page path), in Next.js's words: an Error
 * keeps its stack under the route's message, a string is quoted, and any
 * other value is logged after the message as itself. Next.js's well-known
 * signals (redirects, HTTP access fallbacks, client-render bail-outs, dynamic
 * usage) aren't printed.
 *
 * Ported from Next.js 16.4.6:
 * packages/next/src/server/app-render/prospective-render-utils.ts
 */
export function printDebugThrownValueForProspectiveRender(thrownValue: unknown, route: string): void {
  if (
    isBailoutToCSRError(thrownValue) ||
    isNextRouterError(thrownValue) ||
    isDynamicServerError(thrownValue)
  ) {
    return;
  }

  // Next.js names the route by its page path (`/blog/[slug]`).
  const prefix = `Route ${patternToNextFormat(route)} errored during the prospective render. These errors are normally ignored and may not prevent the route from prerendering but are logged here because build debugging is enabled.`;
  let message: string | undefined;
  if (
    typeof thrownValue === "object" &&
    thrownValue !== null &&
    typeof (thrownValue as { message?: unknown }).message === "string"
  ) {
    message = (thrownValue as { message: string }).message;
    const originalStack = (thrownValue as { stack?: unknown }).stack;
    if (typeof originalStack === "string") {
      const stackStart = originalStack.indexOf("\n");
      if (stackStart > -1) {
        const error = new Error(`${prefix}\n          \nOriginal Error: ${message}`);
        error.stack = "Error: " + error.message + originalStack.slice(stackStart);
        console.error(error);
        return;
      }
    }
  } else if (typeof thrownValue === "string") {
    message = thrownValue;
  }

  if (message) {
    console.error(
      `${prefix} No stack was provided.\n          \nOriginal Message: ${message}`,
    );
    return;
  }

  console.error(`${prefix} The thrown value is logged just following this message`);
  console.error(thrownValue);
}
