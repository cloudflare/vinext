// An optional catch-all entry without its own `slug` key, which Next.js
// rejects (test/e2e/dynamic-optional-routing/fixtures/missing-param.js). The
// build doesn't name it as listed, so its render's fallback gate still decides.
import fs from "node:fs";

export async function getStaticPaths() {
  const log = process.env["VINEXT_GSP_CALL_LOG"];
  if (log) fs.appendFileSync(log, "invalid\n");
  return { paths: [{ params: {} }], fallback: false };
}

export async function getStaticProps({ params }) {
  return { props: { slug: params.slug ?? null } };
}

export default function Invalid() {
  return <p>invalid</p>;
}
