import { getResults } from "../_lib/record";

export const dynamic = "force-dynamic";

export async function GET() {
  return Response.json(getResults());
}
