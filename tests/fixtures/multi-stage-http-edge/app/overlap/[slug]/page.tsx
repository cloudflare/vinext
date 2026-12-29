// A closed route next to a catch-all: a slug it doesn't list goes on to
// `overlap/[...rest]`, as in Next.js's dynamic-params-request-modes test.
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "known" }];
}

export default async function OverlapSlugPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <p data-testid="overlap-route">{`overlap-slug:${slug}`}</p>;
}
