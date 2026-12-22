export default async function NestedRetentionItemInfoPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <p>children item info {id}</p>;
}
