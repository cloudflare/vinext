export default async function NestedRetentionOuterItemPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <p>outer item {id}</p>;
}
