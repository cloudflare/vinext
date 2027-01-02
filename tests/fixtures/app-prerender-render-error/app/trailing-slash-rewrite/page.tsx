// A page whose own path a `beforeFiles` rewrite in next.config.mjs only adds a
// trailing slash to, which App Router matching drops. `next build` renders
// this page itself, so its error fails the build.
export default function Page(): React.ReactNode {
  throw new Error("boom from page behind a trailing-slash rewrite");
}
