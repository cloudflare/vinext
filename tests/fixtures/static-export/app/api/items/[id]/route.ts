export function generateStaticParams() {
  return [{ id: "first" }, { id: "second" }, { id: "with space" }, { id: "a/b" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return Response.json({ id });
}
