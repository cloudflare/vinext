// A Pages Router page without data methods whose render throws. `_app` has
// getInitialProps, so `next build` doesn't prerender this page, and its error
// fails no build.
export default function Page(): React.ReactNode {
  throw new Error("boom from a page _app's getInitialProps opts out");
}
