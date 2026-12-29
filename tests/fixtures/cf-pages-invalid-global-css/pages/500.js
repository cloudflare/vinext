// A custom 500 page. `next dev` doesn't use it for an error (base-server.ts
// skips ensuring /500 in development), so a css-global error renders
// `_error` instead, and this page's getStaticProps never runs.
export async function getStaticProps() {
  throw new Error("pages/500.js getStaticProps ran");
}

export default function ServerError() {
  return <div>Custom 500 page.</div>;
}
