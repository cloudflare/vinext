// The build can't read a re-exported dynamicParams, and Next.js fails the
// export when it is true, so the handler is left out rather than guessed.
export { dynamicParams } from "./config";

export function generateStaticParams() {
  return [{ id: "first" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return Response.json({ id });
}
