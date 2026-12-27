// Ranks below `pages/chain/a/b/c/[id]` and is closed too, so a path that page
// rejects and this route does not list goes on to `pages/chain/a/[...all]`.
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ rest: ["app-listed"] }];
}

export default async function Page({ params }: { params: Promise<{ rest: string[] }> }) {
  const { rest } = await params;
  return <div id="route">app chain rest: [{rest.join("|")}]</div>;
}
