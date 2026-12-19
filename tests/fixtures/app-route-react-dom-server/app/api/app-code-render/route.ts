// App code that imports react-dom's Fizz entries in a route handler keeps
// react-dom's react-server stubs, which throw. Only dependencies (under
// node_modules) get React's Fizz build; Next.js fails the build for app code
// that imports react-dom/server in a server file.
export const dynamic = "force-dynamic";

const loaders = [
  () => import("react-dom/server"),
  () => import("react-dom/static"),
  () => import("react-dom/server.edge"),
];

export async function GET() {
  const results: string[] = [];
  for (const load of loaders) {
    try {
      await load();
      results.push("loaded");
    } catch (error) {
      results.push(error instanceof Error ? error.message : String(error));
    }
  }
  return Response.json(results);
}
