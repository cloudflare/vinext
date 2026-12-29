// Only the nested @outer/@inner/[slug] page has a generator, and it isn't run.
export const dynamicParams = false;

export default async function NestedParamsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <p id="nested-params-page">nested params page: {id}</p>;
}
