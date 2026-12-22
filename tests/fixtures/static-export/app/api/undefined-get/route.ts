// GET is exported as undefined, so Next.js's `userland["GET"]` check doesn't
// see one: no static-config error, and nothing is written.
export const GET = undefined;

export async function POST() {
  return new Response(null, { status: 204 });
}
