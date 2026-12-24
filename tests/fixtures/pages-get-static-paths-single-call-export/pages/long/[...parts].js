// A valid catch-all path of 1,600 one-character segments. Its URL is about
// 3 KB, well inside Node's 16 KB header limit, so naming the page for its
// render must not add a header that grows with the params.
import fs from "node:fs";

export async function getStaticPaths() {
  const log = process.env["VINEXT_GSP_CALL_LOG"];
  if (log) fs.appendFileSync(log, "long\n");
  return {
    paths: [{ params: { parts: Array.from({ length: 1600 }, () => "a") } }],
    fallback: false,
  };
}

export async function getStaticProps({ params }) {
  return { props: { count: params.parts.length } };
}

export default function Long({ count }) {
  return <p>long {count}</p>;
}
