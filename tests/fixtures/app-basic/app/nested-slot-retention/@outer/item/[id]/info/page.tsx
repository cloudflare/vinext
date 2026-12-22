export default async function NestedRetentionOuterItemInfoPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <p>outer item info {id}</p>;
}
