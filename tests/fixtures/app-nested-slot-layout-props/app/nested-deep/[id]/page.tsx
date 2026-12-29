export default async function NestedDeepPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <p id="nested-deep-page">nested deep page: {id}</p>;
}
