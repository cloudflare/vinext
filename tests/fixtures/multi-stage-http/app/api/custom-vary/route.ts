import { connection } from "next/server";

// Cache Components rejects a `revalidate` segment config. `connection()` keeps
// this a request-time handler, so each request mints a fresh token.
export async function GET(): Promise<Response> {
  await connection();
  return Response.json(
    { "data-render-token": crypto.randomUUID() },
    { headers: { Vary: "X-Http-Variant" } },
  );
}
