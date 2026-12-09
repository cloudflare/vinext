import { createAccount } from "../../lib/actions";
import { renderEmail } from "../../lib/email";

// A route handler that calls a "use server" function and renders with
// react-dom/server in the same request (#1246).
export async function GET() {
  const account = await createAccount("Grace");
  const html = await renderEmail("Grace");
  return Response.json({ account, html });
}
