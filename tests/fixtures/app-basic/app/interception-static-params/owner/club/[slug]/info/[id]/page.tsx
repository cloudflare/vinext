// The canonical route Next.js 16.4 requires for every interception route:
// a hard load of the intercepted URL renders it.
import { ItemPage, type ItemParams } from "../../../../../_components/club";

export default function Page({ params }: { params: ItemParams }) {
  return <ItemPage kind="Info" params={params} />;
}
