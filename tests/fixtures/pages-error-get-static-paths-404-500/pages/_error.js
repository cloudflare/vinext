// `next build` runs isPageStatic on a custom _error whatever the app's /404
// and /500 (build/index.ts `errorPageStaticResult`), and fails with
// "getStaticPaths can only be used with dynamic pages, not '/_error'."
export async function getStaticProps() {
  return { props: {} };
}

export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function CustomError() {
  return <p>custom error</p>;
}
