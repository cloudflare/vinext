// Stand-in for the Next.js test's mock GraphQL endpoint (`pages/api/query.ts`),
// which answers `query pagesQuery { greeting }` with "Hello, World!".
// relay-runtime is not installed in this repository, so the page runs the
// operation text from the generated artifact through this resolver instead.
export function executeQuery(text) {
  if (!/^query pagesQuery \{\s*greeting\s*\}\s*$/.test(text)) {
    throw new Error(`Unexpected operation: ${text}`);
  }
  return { greeting: "Hello, World!" };
}
