// The destination of the fixture's config rewrites. Its own listed path renders,
// and a rewritten render of another page's path must not call its
// getStaticPaths again.
import fs from "node:fs";

export async function getStaticPaths() {
  const log = process.env["VINEXT_GSP_CALL_LOG"];
  if (log) fs.appendFileSync(log, "rewrite-to\n");
  return { paths: [{ params: { slug: "a" } }], fallback: false };
}

export async function getStaticProps({ params }) {
  return { props: { slug: params.slug } };
}

export default function Page({ slug }) {
  return <p>rewrite-to {slug}</p>;
}
