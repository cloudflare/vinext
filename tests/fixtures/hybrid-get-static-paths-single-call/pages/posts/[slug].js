// A dynamic SSG page whose getStaticPaths records every call. `next build`
// calls getStaticPaths once per page (build/utils.ts isPageStatic ->
// buildPagesStaticPaths) and prerenders the returned paths without calling it
// again. The log path comes from the test, so calls in any prerender process
// are counted.
import fs from "node:fs";

export async function getStaticPaths() {
  const log = process.env["VINEXT_GSP_CALL_LOG"];
  if (log) fs.appendFileSync(log, "posts\n");
  return { paths: [{ params: { slug: "a" } }, { params: { slug: "b" } }], fallback: false };
}

export async function getStaticProps({ params }) {
  return { props: { slug: params.slug } };
}

export default function Post({ slug }) {
  return <p>post {slug}</p>;
}
