// Next.js rejects this file at build time: a route handler cannot export both
// `runtime = "edge"` and `generateStaticParams` (error E42).
export const runtime = "edge";

export function generateStaticParams() {
  return [{ id: "1" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return Response.json({ id });
}
