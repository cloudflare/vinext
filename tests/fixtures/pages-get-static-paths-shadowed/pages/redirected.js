// getStaticPaths without getStaticProps on a page without dynamic segments,
// shadowed by a next.config redirect. `next build` prerenders the page module
// directly, without routing, so its render throws and the build fails.
export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function Page() {
  return <p>redirected page</p>;
}
