import { getDigestForWellKnownError } from "./app-rsc-errors.js";
import {
  isNavigationSignalError,
  isValidNavigationSignalError,
} from "../utils/navigation-signal.js";

/** Like Next.js, a discarded first render's errors print only when build debugging is on. */
export function isBuildDebugLoggingEnabled(): boolean {
  return Boolean(process.env.NEXT_DEBUG_BUILD || process.env.__NEXT_VERBOSE_LOGGING);
}

/**
 * Like Next.js's isNextRouterError, which validates the whole digest, a
 * malformed navigation digest is an ordinary error, not control flow.
 */
export function isMalformedNavigationSignalError(error: unknown): boolean {
  return isNavigationSignalError(error) && !isValidNavigationSignalError(error);
}

/**
 * Prints an error of a render whose output is discarded, as the final render
 * runs anyway and decides the route's output.
 *
 * Ported from Next.js: packages/next/src/server/app-render/prospective-render-utils.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/prospective-render-utils.ts
 */
export function printDebugThrownValueForProspectiveRender(
  thrownValue: unknown,
  route: string,
): void {
  if (
    getDigestForWellKnownError(thrownValue) !== undefined &&
    !isMalformedNavigationSignalError(thrownValue)
  ) {
    return;
  }

  const preamble = `Route ${route} errored during the prospective render. These errors are normally ignored and may not prevent the route from prerendering but are logged here because build debugging is enabled.`;
  let message: string | undefined;
  if (
    typeof thrownValue === "object" &&
    thrownValue !== null &&
    "message" in thrownValue &&
    typeof thrownValue.message === "string"
  ) {
    message = thrownValue.message;
    if ("stack" in thrownValue && typeof thrownValue.stack === "string") {
      const stackStart = thrownValue.stack.indexOf("\n");
      if (stackStart > -1) {
        const error = new Error(`${preamble}\n\nOriginal Error: ${message}`);
        error.stack = "Error: " + error.message + thrownValue.stack.slice(stackStart);
        console.error(error);
        return;
      }
    }
  } else if (typeof thrownValue === "string") {
    message = thrownValue;
  }

  if (message) {
    console.error(`${preamble} No stack was provided.\n\nOriginal Message: ${message}`);
    return;
  }

  console.error(`${preamble} The thrown value is logged just following this message`);
  console.error(thrownValue);
}
