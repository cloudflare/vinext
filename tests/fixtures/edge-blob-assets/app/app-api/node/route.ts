// A Node.js route handler: Next.js compiles it for Node.js, which keeps the
// URL a `file:` URL naming the source file.
export function GET(): Response {
  let protocol = "unresolved";
  try {
    protocol = new URL("../../../src/text-file.txt", import.meta.url).protocol;
  } catch {}
  return new Response(protocol);
}
