// A CommonJS dependency require()s an import-only package inside a try, at
// the top level and inside a function: Node's error is caught both times.
import { code, lazy, value } from "cjs-guarded-import-only-package";

export const dynamic = "force-dynamic";

export default function Page() {
  return <p id="props">{JSON.stringify({ value, code, lazy })}</p>;
}
