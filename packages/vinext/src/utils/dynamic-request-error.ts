/**
 * The error a too-dynamic `require()` / `import()` throws once
 * `vinext:ignore-dynamic-requests` has compiled it away, matching Turbopack's
 * message and `MODULE_NOT_FOUND` code.
 */
export const DYNAMIC_REQUEST_ERROR = "Cannot find module as expression is too dynamic";

/** Whether `err` is the error that a compiled too-dynamic request throws. */
export function isDynamicRequestError(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const { code, message } = err as { code?: unknown; message?: unknown };
  return code === "MODULE_NOT_FOUND" && message === DYNAMIC_REQUEST_ERROR;
}
