export const revalidate = 0;

export async function GET() {
  return new Response("route handler with revalidate = 0");
}
