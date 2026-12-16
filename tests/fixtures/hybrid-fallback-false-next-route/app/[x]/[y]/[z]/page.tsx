// Lists a path that only reaches a Pages route.
export function generateStaticParams() {
  return [{ x: "gen", y: "x", z: "app-gen" }];
}

export default async function Page({
  params,
}: {
  params: Promise<{ x: string; y: string; z: string }>;
}) {
  const { x, y, z } = await params;
  return <div id="route">app gen: [{[x, y, z].join("|")}]</div>;
}
