import type { NextRequest } from "next/server";
import { readCalls } from "../state";

export const dynamic = "force-dynamic";

export function GET(request: NextRequest) {
  return Response.json({ calls: readCalls(request.nextUrl.searchParams.get("key") ?? "default") });
}
