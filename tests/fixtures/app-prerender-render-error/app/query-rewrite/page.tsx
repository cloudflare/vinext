// A page whose own path a `beforeFiles` rewrite in next.config.mjs only adds a
// query to. `next build` renders this page itself, so its error fails the
// build, as for any other static page.
export default function Page(): React.ReactNode {
  throw new Error("boom from page behind a query-only rewrite");
}
