import { connection } from "next/server";

// Cache Components rejects a `revalidate` segment config. The handler's own
// Cache-Control and CDN-Cache-Control carry its 60-second shared policy, and
// `connection()` keeps it a request-time handler.
export async function GET(request: Request): Promise<Response> {
  await connection();
  return Response.json(
    {
      "data-render-token": crypto.randomUUID(),
      nextUrl: request.headers.get("Next-Url"),
    },
    {
      headers: {
        "Cache-Control": "public, max-age=0, must-revalidate",
        "CDN-Cache-Control": "public, s-maxage=60",
        Vary: "Next-Url",
      },
    },
  );
}
