import { executeQuery } from "../lib/execute-query.js";
import pagesQuery from "../queries/pagesQuery.js";

export default function Index({ greeting }) {
  return <p>{greeting}</p>;
}

export function getServerSideProps() {
  // `pagesQuery` is the generated artifact once `compiler.relay` has replaced
  // the `graphql` tagged template in queries/pagesQuery.js.
  const result = executeQuery(pagesQuery.params.text);
  return { props: { greeting: result.greeting } };
}
