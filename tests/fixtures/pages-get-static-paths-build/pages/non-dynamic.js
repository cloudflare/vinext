// getStaticPaths without getStaticProps on a page `next build` prerenders: the
// render throws, which fails the build.
export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function Page() {
  return <p>non-dynamic page</p>;
}
