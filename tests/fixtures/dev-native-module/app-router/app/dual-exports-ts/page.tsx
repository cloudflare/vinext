// A TypeScript CommonJS dependency (`export =`) require()s a package whose
// exports map has distinct `import` and `require` targets, so Node (and next
// dev) selects the `require` target.
import wrapper from "dual-exports-ts-wrapper";

export const dynamic = "force-dynamic";

export default function Page() {
  return <p id="props">{JSON.stringify(wrapper)}</p>;
}
