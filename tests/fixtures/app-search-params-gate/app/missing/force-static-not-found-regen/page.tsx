import { notFound } from "next/navigation";
import { RenderId } from "../../fixture-parts";

// Calls notFound() once the test marks the page missing, so a regeneration
// renders the not-found fallback.
export const dynamic = "force-static";
export const revalidate = 1;

export default function Page() {
  if (Reflect.get(globalThis, "__SEARCH_PARAMS_GATE_PAGE_MISSING__") === true) notFound();
  return <RenderId />;
}
