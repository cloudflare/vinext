// POST is exported through destructuring, so this isn't statically generated
// in Next.js and isn't written to the export.
export const revalidate = false;

const handlers = {
  async POST() {
    return new Response(null, { status: 204 });
  },
};

export const { POST } = handlers;

export async function GET() {
  return new Response("route handler with a destructured POST");
}
