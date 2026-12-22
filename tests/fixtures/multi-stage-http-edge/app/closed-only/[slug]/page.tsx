// A closed route nothing else claims a rejected slug from.
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "known" }];
}

export default async function ClosedOnlyPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <p data-testid="overlap-route">{`closed-only:${slug}`}</p>;
}
