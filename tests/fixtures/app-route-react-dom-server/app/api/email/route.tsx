import { renderEmail } from "../../lib/email";

export async function GET() {
  return new Response(await renderEmail("Ada"), { headers: { "content-type": "text/html" } });
}
