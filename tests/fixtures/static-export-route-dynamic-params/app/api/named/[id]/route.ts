// The same config through a named export: Next.js reads the module's
// namespace, so it fails the export too.
const dynamicParams = true;
export { dynamicParams };

export function generateStaticParams() {
  return [{ id: "first" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return Response.json({ id });
}
