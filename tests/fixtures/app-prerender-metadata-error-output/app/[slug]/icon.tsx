// A metadata route whose generateStaticParams throws. `next build` logs the
// error and `Failed to collect page data for /[slug]/icon`.
export async function generateStaticParams(): Promise<{ slug: string }[]> {
  throw new Error("boom from metadata generateStaticParams");
}

export default function Icon(): Response {
  return new Response("icon", { headers: { "content-type": "text/plain" } });
}
