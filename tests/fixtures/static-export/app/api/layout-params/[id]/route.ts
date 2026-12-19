export const dynamicParams = false;

export function generateStaticParams() {
  return [{ id: "own" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return Response.json({ id });
}
