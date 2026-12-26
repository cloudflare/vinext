// Libraries that can't import Next.js's internals, such as next-safe-action,
// carry a copy of its isRedirectError and rethrow only the errors it accepts,
// turning anything else into a result. This mirrors that pattern.
//
// Copied from Next.js: packages/next/src/client/components/redirect-error.ts
function isRedirectError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("digest" in error)) return false;
  if (typeof error.digest !== "string") return false;
  const digest = error.digest.split(";");
  const [errorCode, type] = digest;
  const destination = digest.slice(2, -2).join(";");
  const status = digest.at(-2);
  const statusCode = Number(status);
  return (
    errorCode === "NEXT_REDIRECT" &&
    (type === "replace" || type === "push") &&
    typeof destination === "string" &&
    !isNaN(statusCode) &&
    [303, 307, 308].includes(statusCode)
  );
}

export async function safeCall<T>(
  fn: () => Promise<T>,
): Promise<{ data: T } | { serverError: string }> {
  try {
    return { data: await fn() };
  } catch (error) {
    if (isRedirectError(error)) throw error;
    return { serverError: "Something went wrong while executing the operation." };
  }
}
