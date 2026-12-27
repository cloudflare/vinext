// A shared-cache candidate through its own CDN policy, so the application's
// Vary field is what keeps it out of host storage.
export function GET(): Response {
  return Response.json(
    { "data-render-token": crypto.randomUUID() },
    {
      headers: {
        "Cache-Control": "public, max-age=0, must-revalidate",
        "CDN-Cache-Control": "public, s-maxage=60",
        Vary: "X-Http-Variant",
      },
    },
  );
}
