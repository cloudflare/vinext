// A /_next/image source a Route Handler answers with a success status and no
// body, which Next.js refuses as an invalid internal response.
// Used by tests/app-router-production-server.test.ts.
export async function GET(_request: Request, { params }: { params: Promise<{ status: string }> }) {
  const { status } = await params;
  return new Response(null, { status: Number(status) });
}
