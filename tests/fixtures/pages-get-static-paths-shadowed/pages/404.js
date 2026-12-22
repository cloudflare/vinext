// A custom /404 page with getStaticPaths, shadowed by a redirect of /404.
// `next build` prerenders it without routing, and its render throws.
export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function Custom404() {
  return <p>custom 404</p>;
}
