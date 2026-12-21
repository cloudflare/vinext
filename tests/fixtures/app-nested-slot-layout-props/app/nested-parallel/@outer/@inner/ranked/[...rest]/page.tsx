export default async function NestedInnerRankedRestPage({
  params,
}: {
  params: Promise<{ rest: string[] }>;
}) {
  const { rest } = await params;
  return <p id="nested-inner-ranked-rest-page">nested inner ranked rest: {rest.join("/")}</p>;
}
