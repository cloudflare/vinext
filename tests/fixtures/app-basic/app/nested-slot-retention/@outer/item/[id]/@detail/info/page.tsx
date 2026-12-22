export default async function NestedRetentionDetailInfoPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  return <p>detail info {id}</p>;
}
