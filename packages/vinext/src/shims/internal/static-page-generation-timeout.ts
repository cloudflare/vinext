/**
 * `staticPageGenerationTimeout`, which the server reads from a define
 * (`process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT`).
 */

// The define holds the resolved config value as a string, which may be
// `"Infinity"`: like Next.js, any configured number is used as is.
export function readSecondsDefine(value: string | undefined): number | undefined {
  if (value === undefined || value === "") return undefined;
  // The plugin writes the resolved config value, which may be NaN, as
  // Next.js keeps a configured NaN.
  return Number(value);
}

/** `staticPageGenerationTimeout` in seconds. Defaults to 60, as in Next.js. */
export function getStaticPageGenerationTimeoutSeconds(): number {
  try {
    // Keep this direct reference so Vite's define transform can inline it for
    // Worker bundles where the process global might not exist at runtime.
    return readSecondsDefine(process.env.__VINEXT_STATIC_PAGE_GENERATION_TIMEOUT) ?? 60;
  } catch (error) {
    if (error instanceof ReferenceError) return 60;
    throw error;
  }
}
