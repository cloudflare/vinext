export const fetchCache = "force-cache";

export async function GET() {
  return new Response("route GET with fetchCache");
}
