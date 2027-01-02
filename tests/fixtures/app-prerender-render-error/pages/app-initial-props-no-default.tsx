// A page without a default export, which the fixture's `_app` getInitialProps
// opts out of static generation. `next build` still fails for it: it checks
// every page's default export before it decides whether to prerender it.
export const config = {};
