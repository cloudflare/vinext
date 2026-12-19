// Renders HTML with a library that imports react-dom's explicit edge and
// browser builds.
import { createElement } from "react";
import {
  Email,
  renderWithExplicitBuilds,
} from "../../../deps/node_modules/fake-email-render/index.js";

export const dynamic = "force-dynamic";

export async function GET() {
  const html = await renderWithExplicitBuilds(createElement(Email, { name: "Build" }));
  return new Response(html, { headers: { "content-type": "text/html" } });
}
