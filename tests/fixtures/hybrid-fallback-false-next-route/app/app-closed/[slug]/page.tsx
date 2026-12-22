// Closed App route: lists only `listed`, so it rejects any other slug and
// routing goes on to `pages/app-closed/[...rest]`.
export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "listed" }];
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <div id="route">app closed slug: {slug}</div>;
}
