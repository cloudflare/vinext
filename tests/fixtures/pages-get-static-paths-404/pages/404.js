// A custom /404 with getStaticProps and getStaticPaths. `next build` runs
// isPageStatic (build/utils.ts) on /404 like any other page, and rejects it
// with "getStaticPaths can only be used with dynamic pages".
export async function getStaticProps() {
  return { props: {} };
}

export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function Custom404() {
  return <p>custom 404</p>;
}
