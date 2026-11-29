import { renderToString } from "react-dom/server.edge";

export async function GET() {
  try {
    renderToString(null);
    return new Response("rendered");
  } catch (error) {
    return new Response(String(error), { status: 500 });
  }
}
