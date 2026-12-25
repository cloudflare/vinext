export default async function NestedParamsOuterPage({
  params,
}: {
  params: Promise<Record<string, string>>;
}) {
  return <p id="nested-params-outer-page">nested params outer: {JSON.stringify(await params)}</p>;
}
