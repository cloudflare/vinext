export function generateStaticParams() {
  return [{ slug: "allowed" }];
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <h1 id="page-heading">open {slug}</h1>;
}
