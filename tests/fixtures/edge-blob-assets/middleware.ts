// Middleware runs on the edge runtime unless it sets `runtime = "nodejs"`.
export const config = { matcher: "/middleware-asset" };

export default async function middleware(): Promise<Response> {
  const asset = await fetch(new URL("./src/text-file.txt", import.meta.url));
  return new Response(await asset.text());
}
