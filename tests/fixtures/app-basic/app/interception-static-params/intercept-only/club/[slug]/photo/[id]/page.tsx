// The canonical route Next.js 16.4 requires for every interception route:
// a hard load of the intercepted URL renders it.
import { ItemPage, type ItemParams } from "../../../../../_components/club";

// The params the intercept generates, so a URL it rejects is a 404 here too.
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "acme", id: "1" }];
}

export default function Page({ params }: { params: ItemParams }) {
  return <ItemPage kind="Photo" params={params} />;
}
