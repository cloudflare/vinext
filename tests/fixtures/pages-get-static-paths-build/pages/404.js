// A custom /404 page with getStaticPaths and no getStaticProps: `next build`
// prerenders it, and the render throws, which fails the build.
export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function Custom404() {
  return <p>custom 404</p>;
}
