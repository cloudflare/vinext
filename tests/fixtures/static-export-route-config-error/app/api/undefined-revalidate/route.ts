// `revalidate = undefined` is no static config, so Next.js fails the export.
export const revalidate = undefined;

export async function GET() {
  return new Response("route handler with an undefined revalidate");
}
