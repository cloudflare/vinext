// `dynamicParams` declared as a function, not a boolean. Next.js reads the
// module's exports and rejects the value, so the build leaves this handler
// out instead of writing it.
export function dynamicParams() {
  return false;
}

export function generateStaticParams() {
  return [{ id: "first" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return Response.json({ id });
}
