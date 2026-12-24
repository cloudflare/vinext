// The second page a `/chain/<one segment>` path matches, past `chain/[slug]`.
import fs from "node:fs";

export async function getStaticPaths() {
  const log = process.env["VINEXT_GSP_CALL_LOG"];
  if (log) fs.appendFileSync(log, "chain-rest\n");
  return { paths: [{ params: { rest: ["rest-listed"] } }], fallback: false };
}

export async function getStaticProps({ params }) {
  return { props: { rest: params.rest } };
}

export default function ChainRest({ rest }) {
  return <p>chain-rest {rest.join("/")}</p>;
}
