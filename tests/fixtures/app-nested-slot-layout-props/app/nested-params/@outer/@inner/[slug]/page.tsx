export function generateStaticParams() {
  return [{ slug: "generated" }];
}

export default async function NestedParamsInnerPage({
  params,
}: {
  params: Promise<Record<string, string>>;
}) {
  return <p id="nested-params-inner-page">nested params inner: {JSON.stringify(await params)}</p>;
}
