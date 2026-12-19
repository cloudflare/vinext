// Both values name the file `api/collapsed/%252F`: Next.js renders it once,
// with the last params.
export function generateStaticParams() {
  return [{ id: "%2F" }, { id: "%252F" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return Response.json({ id });
}
