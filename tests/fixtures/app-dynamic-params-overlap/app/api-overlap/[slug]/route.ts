// Closed Route Handler: lists only `known`.
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "known" }];
}

export async function GET() {
  return Response.json({ route: "specific" });
}
