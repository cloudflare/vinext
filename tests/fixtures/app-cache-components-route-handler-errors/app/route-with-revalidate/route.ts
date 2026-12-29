export const revalidate = 60;

export async function GET() {
  return new Response("route GET with revalidate");
}
