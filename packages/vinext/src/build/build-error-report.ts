/**
 * Build errors vinext reports itself, the way `next build` prints them.
 *
 * Next.js's build CLI catches a build error and prints it to stderr as is:
 * `> Build error occurred`, then the error, its multi-line message unindented
 * (packages/next/src/cli/next-build.ts, `printAndExit(err)`). Next.js's tests
 * read these messages back from the CLI output and snapshot them, as
 * test/e2e/app-dir/canonical-interception-routes,
 * test/e2e/app-dir/unmatched-app-pages and
 * test/e2e/app-dir/incompatible-parallel-route-slots do.
 *
 * Under Vite, an error a plugin throws reaches the CLI wrapped: Rolldown
 * prefixes it with `Build failed with 1 error:` and `[plugin name]`, and Vite
 * 8.4.2's CLI prints the whole thing indented by two spaces
 * (`logStartupError`), so every line of the message moves. vinext prints the
 * error itself, unindented, before the build fails, and throws a one-line
 * error that points at it, so Vite's own print doesn't repeat the message.
 */

/** `next build`'s report of a build error: the header, then the error. */
export function formatNextBuildError(error: Error): string {
  return `> Build error occurred\n${error.name}: ${error.message}`;
}

/**
 * Print `error` as `next build` does and return the error to throw in its
 * place. The returned error's message names the reported error without
 * repeating it.
 */
export function reportNextBuildError(
  error: Error,
  print: (text: string) => void = (text) => console.error(text),
): Error {
  print(`\n${formatNextBuildError(error)}\n`);
  return new Error(`Build failed with ${error.name}, reported above.`);
}
