// Static, but its POST keeps it out of the export, so the export never
// renders it for itself.
export const revalidate = false;

export async function GET(): Promise<Response> {
  throw new Error("route handler reached through a rewrite failed");
}

export async function POST(): Promise<Response> {
  return new Response(null, { status: 204 });
}
