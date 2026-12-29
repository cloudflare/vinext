// Exports a mutating method, so it is never prerendered: Next.js throws before
// it invokes GET (AppRouteRouteModule.executePrerender). The build must not
// wait on a GET that never settles.
export async function GET(): Promise<Response> {
  await new Promise(() => {});
  return new Response("unreachable");
}

export async function POST(): Promise<Response> {
  return new Response("posted");
}
