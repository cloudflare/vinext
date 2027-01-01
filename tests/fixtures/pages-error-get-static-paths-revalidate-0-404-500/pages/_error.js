// `next build` checks a custom _error's exports in isPageStatic before it runs
// getStaticProps, so `revalidate: 0` doesn't keep it from failing with
// "getStaticPaths can only be used with dynamic pages, not '/_error'."
export async function getStaticProps() {
  return { props: {}, revalidate: 0 };
}

export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function CustomError() {
  return <p>custom error</p>;
}
