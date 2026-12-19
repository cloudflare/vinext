// Next.js fails a static export for a dynamic route that sets
// `dynamicParams = true`, even with generateStaticParams.
export const dynamicParams = true;

export function generateStaticParams() {
  return [{ id: "first" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return Response.json({ id });
}
