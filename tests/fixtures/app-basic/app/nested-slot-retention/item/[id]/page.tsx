export default async function NestedRetentionItemPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <p>children item {id}</p>;
}
