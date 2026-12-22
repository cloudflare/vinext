// `dynamicParams = false` through an aliased export still exports.
const staticParamsOnly = false;
export { staticParamsOnly as dynamicParams };

export function generateStaticParams() {
  return [{ id: "first" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return Response.json({ id });
}
