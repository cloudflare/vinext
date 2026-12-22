// The not-found page an unmatched URL renders, which Next.js renders as its
// own page, /_not-found.
import { testRequestAPIs } from "./_lib/record";

export default function NotFound() {
  testRequestAPIs("/_not-found");
  return <p>not-found</p>;
}
