// Never settles: the build must give up on it at the task deadline rather
// than wait, as Next.js aborts its final prerender pass there.
export async function GET(): Promise<Response> {
  await new Promise(() => {});
  return new Response("unreachable");
}
