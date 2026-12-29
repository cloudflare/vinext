// The first of two `fallback: false` pages a `/chain/<one segment>` path
// matches. `next build` renders `/chain/rest-listed` by `chain/[...rest]`, the
// page that listed it, so this page's getStaticPaths isn't called for it.
import fs from "node:fs";

export async function getStaticPaths() {
  const log = process.env["VINEXT_GSP_CALL_LOG"];
  if (log) fs.appendFileSync(log, "chain-slug\n");
  return { paths: [{ params: { slug: "slug-listed" } }], fallback: false };
}

export async function getStaticProps({ params }) {
  return { props: { slug: params.slug } };
}

export default function ChainSlug({ slug }) {
  return <p>chain-slug {slug}</p>;
}
