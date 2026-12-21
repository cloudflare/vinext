import { getPrivateCookieValue } from "../value";

export async function GET() {
  return Response.json({ value: await getPrivateCookieValue() });
}
