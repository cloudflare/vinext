// Renders an email to HTML with a library that uses react-dom/server, as
// @react-email/render does.
import { createElement } from "react";
import { Email, render } from "../../../deps/node_modules/fake-email-render/index.js";

export const dynamic = "force-dynamic";

export async function GET() {
  const html = await render(createElement(Email, { name: "World" }));
  return new Response(html, { headers: { "content-type": "text/html" } });
}
