// A dynamic page whose listed path a config rewrite (next.config.mjs) sends to
// /rewrite-to/[slug].
import fs from "node:fs";

export async function getStaticPaths() {
  const log = process.env["VINEXT_GSP_CALL_LOG"];
  if (log) fs.appendFileSync(log, "rewrite-before\n");
  return { paths: [{ params: { slug: "a" } }], fallback: false };
}

export async function getStaticProps({ params }) {
  return { props: { slug: params.slug } };
}

export default function Page({ slug }) {
  return <p>rewrite-before {slug}</p>;
}
