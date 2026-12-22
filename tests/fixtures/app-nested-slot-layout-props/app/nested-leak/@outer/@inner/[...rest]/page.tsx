export default async function NestedLeakInnerPage({
  params,
}: {
  params: Promise<Record<string, string[]>>;
}) {
  return <p id="nested-leak-inner-page">nested leak inner: {JSON.stringify(await params)}</p>;
}
