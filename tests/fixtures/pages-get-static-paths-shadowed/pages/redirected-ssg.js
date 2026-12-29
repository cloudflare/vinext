// getStaticProps with getStaticPaths on a page without dynamic segments,
// shadowed by a next.config redirect. `next build` rejects it in isPageStatic
// (build/utils.ts), which never consults redirects.
export async function getStaticProps() {
  return { props: {} };
}

export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function Page() {
  return <p>redirected ssg page</p>;
}
