import { release } from "../_lib/record";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  release(new URL(request.url).searchParams.get("context")!);
  return new Response(null, { status: 204 });
}
