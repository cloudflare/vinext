import type { NextRequest } from "next/server";

// Ported from Next.js: test/e2e/app-dir/app-routes/app/basic/[tenantID]/search/route.ts
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/app-routes/app/basic/%5BtenantID%5D/search/route.ts
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ tenantID: string }> },
) {
  return Response.json({
    params: await params,
    search: request.nextUrl.searchParams.get("search"),
  });
}
