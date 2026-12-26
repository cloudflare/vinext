// No default export: Next.js throws `The default export is not a React
// Component in "/_not-found/not-found"` for a route miss, and in
// "/not-found" for the root page, whose root segment holds this file.
export function NotFound() {
  return <p>not found</p>;
}
