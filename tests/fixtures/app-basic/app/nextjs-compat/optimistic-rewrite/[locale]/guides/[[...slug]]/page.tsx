export default async function GuidePage({ params }: { params: Promise<{ slug?: string[] }> }) {
  const { slug } = await params;
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  const id = slug === undefined ? "index" : slug.join("-");
  return <h1 id={`guide-${id}-page`}>Guide {id}</h1>;
}
