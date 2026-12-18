// Prerenders HTML with a library that uses react-dom/static.
import { createElement } from "react";
import { Email, prerender } from "../../../__test_packages__/fake-email-render/index.js";

export const dynamic = "force-dynamic";

export async function GET() {
  const html = await prerender(createElement(Email, { name: "Static" }));
  return new Response(html, { headers: { "content-type": "text/html" } });
}
