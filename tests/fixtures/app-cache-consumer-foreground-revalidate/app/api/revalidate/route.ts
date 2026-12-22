import { revalidateTag } from "next/cache";

export async function POST(request: Request) {
  const tag = new URL(request.url).searchParams.get("tag");
  if (!tag) return new Response(null, { status: 400 });
  revalidateTag(tag, "max");
  return new Response(null, { status: 204 });
}
