// A linked (workspace) CommonJS package outside the app root require()s a
// package whose exports map has distinct `import` and `require` targets:
// the App Router counterpart of pages-cjs-dependency's linked assertion.
import { linkedCondition } from "cjs-linked";

export const dynamic = "force-dynamic";

export default function Page() {
  return <p id="props">{JSON.stringify({ linkedCondition })}</p>;
}
