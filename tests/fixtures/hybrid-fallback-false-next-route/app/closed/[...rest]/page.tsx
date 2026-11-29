// Ranks below `pages/closed/[id]`, so it answers only a path that page rejects.
export default async function Page({ params }: { params: Promise<{ rest: string[] }> }) {
  const { rest } = await params;
  return <div id="route">app closed rest: [{rest.join("|")}]</div>;
}
