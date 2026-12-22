// Ported from Next.js: test/e2e/app-dir-export/app/api/txt/route.js
export const revalidate = false;

export async function GET() {
  return new Response("this is plain text");
}
