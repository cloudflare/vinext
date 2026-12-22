// `dynamic` is "force-dynamic" under an alias, which the build can't read.
// Next.js checks it before `revalidate = false`, so the handler is left out
// instead of written.
const mode = "force-dynamic";

export { mode as dynamic };
export const revalidate = false;

export async function GET() {
  return new Response("aliased force-dynamic route handler");
}
