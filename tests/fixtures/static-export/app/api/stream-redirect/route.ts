import { redirect } from "next/navigation";

// Redirects from its body stream, after GET returned. Next.js's export reads
// the body and treats the redirect it throws as dynamic usage, so it writes
// nothing for it.
export const revalidate = false;

export async function GET() {
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        redirect("/");
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(body);
}
