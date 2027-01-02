/**
 * React's large-document diagnostic, a warning rather than a render failure.
 *
 * Ported from Next.js: packages/next/src/server/app-render/react-large-shell-error.ts
 * https://github.com/vercel/next.js/blob/canary/packages/next/src/server/app-render/react-large-shell-error.ts
 */
export function isReactLargeShellError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "message" in error &&
    typeof error.message === "string" &&
    error.message.startsWith("This rendered a large document (>")
  );
}
