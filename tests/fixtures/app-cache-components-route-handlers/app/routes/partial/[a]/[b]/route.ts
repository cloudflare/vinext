// Gives a required param no value. Partial params are a Cache Components page
// (PPR) feature; a Route Handler's set fails the build's param validation.
export function generateStaticParams() {
  return [{ a: undefined, b: "x" }];
}

export async function GET(_request: Request, props: { params: Promise<{ a: string; b: string }> }) {
  return Response.json(await props.params);
}
