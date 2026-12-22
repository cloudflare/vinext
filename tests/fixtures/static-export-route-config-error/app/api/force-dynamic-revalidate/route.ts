// Next.js rejects force-dynamic before it checks for a static signal.
export const dynamic = "force-dynamic";
export const revalidate = false;

export async function GET() {
  return new Response("force-dynamic route handler with revalidate = false");
}
