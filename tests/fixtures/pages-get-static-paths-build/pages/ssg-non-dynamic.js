// getStaticProps with getStaticPaths on a page without dynamic segments.
// `next build` rejects it in isPageStatic (build/utils.ts) with "getStaticPaths
// can only be used with dynamic pages", before any render runs.
export async function getStaticProps() {
  return { props: {} };
}

export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function Page() {
  return <p>ssg non-dynamic page</p>;
}
