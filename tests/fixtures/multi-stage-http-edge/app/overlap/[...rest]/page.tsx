export default async function OverlapRestPage({ params }: { params: Promise<{ rest: string[] }> }) {
  const { rest } = await params;
  return <p data-testid="overlap-route">{`overlap-rest:${rest.join("/")}`}</p>;
}
