// getStaticPaths without getStaticProps on a page without dynamic segments,
// shadowed by a beforeFiles rewrite to another page. `next build` still
// prerenders this page module and fails.
export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function Page() {
  return <p>rewritten page</p>;
}
