/**
 * A type check that found errors. Its message is the formatted diagnostic, or
 * empty when `tsc` already printed the diagnostics itself.
 *
 * Ported from Next.js: packages/next/src/lib/compile-error.ts
 */
export class CompileError extends Error {
  override name = "CompileError";
}
