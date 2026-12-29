export default async function NestedDeepOuterPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <p id="nested-deep-outer-page">nested deep outer: {id}</p>;
}
