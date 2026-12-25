export default async function NestedInnerCatchAllPage({
  params,
}: {
  params: Promise<{ slug: string[] }>;
}) {
  const { slug } = await params;
  return <p id="nested-inner-catch-all-page">nested inner catch-all: {slug.join("/")}</p>;
}
