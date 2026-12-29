export default async function NestedLeakPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <p id="nested-leak-page">nested leak page: {id}</p>;
}
