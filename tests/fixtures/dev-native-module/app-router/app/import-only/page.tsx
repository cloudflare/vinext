// A CommonJS dependency require()s a package whose exports map has only an
// `import` condition: Node's require throws, so the page fails.
import { value } from "cjs-require-import-only-package";

export const dynamic = "force-dynamic";

export default function Page() {
  return <p id="import-only">import only: {value}</p>;
}
