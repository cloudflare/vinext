// An interception, which Next.js renders as its own page: /_feed/(.)photos/[id].
import { connection } from "next/server";
import { testRequestAPIs } from "../../../../_lib/record";

export default async function PhotoModal() {
  await connection();
  testRequestAPIs("/_feed/(.)photos/[id]");
  return <p>photo-modal</p>;
}
