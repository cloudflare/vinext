// The build can't read a `dynamic` exported under an alias, so it leaves the
// handler out instead of failing the export Next.js would write.
const mode = "force-static";

export { mode as dynamic };

export async function GET() {
  return new Response("aliased config route handler");
}
