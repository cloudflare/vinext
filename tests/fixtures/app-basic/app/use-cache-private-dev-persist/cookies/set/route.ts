import { cookies } from "next/headers";
import { getPrivateCookieValue } from "../value";

// Changes the cookie before the private function reads it.
export async function GET() {
  (await cookies()).set("use-cache-private-cookie", "set-by-handler");
  return Response.json({ value: await getPrivateCookieValue() });
}
