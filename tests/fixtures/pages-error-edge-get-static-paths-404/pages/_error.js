// `next build` checks `_error` without its runtime (build/index.ts
// `errorPageStaticResult`) and, without a pages/500, prerenders it as the
// static /500 (`useDefaultStatic500`), whose render rejects getStaticPaths on
// a page without dynamic segments, on the edge runtime too.
export const config = { runtime: "experimental-edge" };

export async function getStaticPaths() {
  return { paths: [], fallback: false };
}

export default function CustomError() {
  return <p>custom error</p>;
}
