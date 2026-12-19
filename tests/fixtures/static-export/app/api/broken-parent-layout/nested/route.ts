export const dynamic = "force-static";

export async function GET() {
  return new Response("written past a layout that fails to load");
}
