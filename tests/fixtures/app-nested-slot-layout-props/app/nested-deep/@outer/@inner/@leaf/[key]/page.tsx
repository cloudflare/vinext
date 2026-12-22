export default async function NestedDeepLeafPage({
  params,
}: {
  params: Promise<Record<string, string>>;
}) {
  return <p id="nested-deep-leaf-page">nested deep leaf: {JSON.stringify(await params)}</p>;
}
