import { getOrCreateAls } from "vinext/shims/internal/als-registry";

// Anchored to a global symbol like every request-scoped storage: each copy of
// this module wraps console.error, and a copy's wrapper reads the store that
// another copy entered only when both share one storage.
export const suppressHookWarningAls = getOrCreateAls<boolean>("vinext.suppressHookWarning.als");

const _origConsoleError = console.error;
console.error = (...args: unknown[]) => {
  if (
    suppressHookWarningAls.getStore() === true &&
    typeof args[0] === "string" &&
    args[0].includes("Invalid hook call")
  )
    return;
  _origConsoleError.apply(console, args);
};
