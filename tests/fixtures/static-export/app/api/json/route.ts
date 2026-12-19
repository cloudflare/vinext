// Ported from Next.js: test/e2e/app-dir-export/app/api/json/route.js
export const dynamic = "force-static";

export async function GET() {
  return Response.json({ answer: 42 });
}
