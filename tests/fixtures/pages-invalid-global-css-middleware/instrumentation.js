// Records each onRequestError() call where the test can read it: the
// instrumentation runs in the dev server's process.
export function onRequestError(error, request) {
  globalThis.__vinextGlobalCssRequestErrors ??= [];
  globalThis.__vinextGlobalCssRequestErrors.push({ message: error.message, path: request.path });
}
