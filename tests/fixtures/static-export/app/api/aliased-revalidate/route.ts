// `revalidate` is 0 under an alias, which the build can't read. Next.js
// writes no file for it, even beside `dynamic = "force-static"`, so the
// handler is left out.
const seconds = 0;

export { seconds as revalidate };
export const dynamic = "force-static";

export async function GET() {
  return new Response("aliased revalidate route handler");
}
