// An object isn't a function, so Next.js doesn't count it as generateStaticParams.
export const generateStaticParams = {};

export async function GET() {
  return new Response("route handler with an object generateStaticParams");
}
