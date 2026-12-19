// Next.js's export rethrows a handler error that isn't dynamic usage, so the
// build fails instead of leaving this file out.
export const dynamic = "force-static";

export async function GET(): Promise<Response> {
  throw new Error("route handler failed at build");
}
