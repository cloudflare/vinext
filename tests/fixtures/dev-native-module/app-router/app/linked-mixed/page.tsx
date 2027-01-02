// A linked package's file mixes an export with a require() of a package whose
// exports map has distinct `import` and `require` targets.
import { loadedFromPackage } from "linked-mixed-wrapper";

export const dynamic = "force-dynamic";

export default function Page() {
  return <p id="props">{JSON.stringify({ loadedFromPackage })}</p>;
}
