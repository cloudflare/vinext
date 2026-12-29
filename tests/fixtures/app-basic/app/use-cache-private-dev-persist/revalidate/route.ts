import { revalidateTag } from "next/cache";

export async function POST() {
  revalidateTag("use-cache-private-dev-persist", { expire: 0 });
  return Response.json({ revalidated: true });
}
