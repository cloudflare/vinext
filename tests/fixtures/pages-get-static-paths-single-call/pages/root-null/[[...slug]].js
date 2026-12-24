// An optional catch-all page that lists its root path as `slug: null`. The build
// prerenders the root with no slug param, and getStaticPaths still runs once.
import fs from "node:fs";

export async function getStaticPaths() {
  const log = process.env["VINEXT_GSP_CALL_LOG"];
  if (log) fs.appendFileSync(log, "root-null\n");
  return { paths: [{ params: { slug: null } }, { params: { slug: ["x"] } }], fallback: false };
}

export async function getStaticProps({ params }) {
  return { props: { slug: params.slug ?? null } };
}

export default function Page({ slug }) {
  return <p>root-null {slug ? slug.join("/") : "root"}</p>;
}
