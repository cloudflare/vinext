// Used by tests/app-router-dev-server.test.ts: a dynamicParams = false route
// handler in an app without fallback rewrites, so a rejected path ends here.
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "listed" }];
}

export async function GET(_request: Request, { params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return new Response(`closed data ${slug}`, { headers: { "content-type": "text/plain" } });
}
