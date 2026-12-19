// Throws while its module loads, before the handler runs. Next.js imports
// each route module during the build, so the build fails.
export const dynamic = "force-static";

function readConfig(): string {
  throw new Error("route handler module failed to load");
}

const config = readConfig();

export async function GET() {
  return new Response(config);
}
