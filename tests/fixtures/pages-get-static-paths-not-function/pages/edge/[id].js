// An edge page with a getStaticPaths export that isn't a function and no
// getStaticProps. Next.js never calls the export for it: `next build` calls it
// only next to getStaticProps (build/utils.ts isPageStatic), and a request runs
// the page as an edge function (next-server.ts renderPageComponent), whose
// render gets only getServerSideProps (build/templates/edge-ssr.ts).
export const config = { runtime: "experimental-edge" };

export const getStaticPaths = {};

export default function EdgePage() {
  return <p>edge page</p>;
}
