// POST is exported as a class, which Next.js's hasNonStaticMethods() sees as
// a truthy method, so this isn't statically generated or written.
export const revalidate = false;

export class POST {}

export async function GET() {
  return new Response("route handler with a class POST");
}
