// A root dynamic route accepts any top-level path, so a 404 page requested
// through routing would render here instead of the not-found page.
export function generateStaticParams() {
  return [{ slug: "hello" }];
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <p>slug page: {slug}</p>;
}
