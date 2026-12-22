// A closed Route Handler next to a catch-all one.
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "known" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return new Response(`overlap-api-slug:${slug}`);
}
