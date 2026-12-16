export async function GET(
  request: Request,
  { params }: { params: Promise<{ segments: string[] }> },
) {
  const { segments } = await params;
  return Response.json({
    data: segments.join("/") === "admin" ? "admin-page" : "public",
    pathname: new URL(request.url).pathname,
    segments,
  });
}
