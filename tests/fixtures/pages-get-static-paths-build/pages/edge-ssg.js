// getStaticProps with getStaticPaths on a page without dynamic segments.
// `next build` rejects it in isPageStatic (build/utils.ts), on the edge
// runtime too.
export const config = { runtime: "experimental-edge" };

export async function getStaticProps() {
  return { props: {} };
}

export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function Page() {
  return <p>edge ssg page</p>;
}
