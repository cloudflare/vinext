// Not a function, so Next.js doesn't count it as generateStaticParams.
export const generateStaticParams = undefined;

export async function GET() {
  return new Response("route handler with an undefined generateStaticParams");
}
