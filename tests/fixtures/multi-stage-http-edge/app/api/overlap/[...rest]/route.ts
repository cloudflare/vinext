export async function GET(_request: Request, { params }: { params: Promise<{ rest: string[] }> }) {
  const { rest } = await params;
  return new Response(`overlap-api-rest:${rest.join("/")}`);
}

export async function POST(request: Request, { params }: { params: Promise<{ rest: string[] }> }) {
  const { rest } = await params;
  return new Response(`overlap-api-rest:${rest.join("/")}:${await request.text()}`);
}
