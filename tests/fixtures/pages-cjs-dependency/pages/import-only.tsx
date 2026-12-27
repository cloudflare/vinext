// A CommonJS dependency requiring a package with only an `import` condition
// fails, as Node's require does.
import { value } from "cjs-require-import-only";

export default function ImportOnlyPage() {
  return <p id="import-only">import only: {value}</p>;
}

export function getServerSideProps() {
  return { props: {} };
}
