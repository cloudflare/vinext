import { notFound } from "next/navigation";

// force-static reads an empty query, so the layout's useSearchParams() never
// bails out, in the page's render or in its not-found fallback's.
export const dynamic = "force-static";

export default function Page() {
  notFound();
}
