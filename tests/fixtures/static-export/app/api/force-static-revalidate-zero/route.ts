// Static through force-static, but revalidate = 0 makes the collected
// revalidate 0, so Next.js's export writes no file for it.
export const dynamic = "force-static";
export const revalidate = 0;

export async function GET() {
  return new Response("force-static route handler with revalidate = 0");
}
