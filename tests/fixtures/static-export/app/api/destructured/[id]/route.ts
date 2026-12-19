// `dynamicParams` from a destructuring export, which the build can't read
// statically. Next.js would read `true` from the module and fail the export,
// so the build leaves this handler out instead of writing it.
export const { dynamicParams } = { dynamicParams: true };

export function generateStaticParams() {
  return [{ id: "first" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return Response.json({ id });
}
