// A dynamic SSG page whose getStaticPaths export is truthy but not a function.
// Next.js checks `!!getStaticPaths` (build/utils.ts isPageStatic) and then
// calls it (build/static-paths/pages.ts), so `next build` fails for this page.
export const getStaticPaths = {};

export async function getStaticProps({ params }) {
  return { props: { id: params.id } };
}

export default function Post({ id }) {
  return <p>post {id}</p>;
}
