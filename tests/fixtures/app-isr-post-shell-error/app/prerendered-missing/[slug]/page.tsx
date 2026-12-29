import { notFound } from "next/navigation";

// An ISR page whose listed paths are prerendered at build. Each calls
// notFound() in the shell, so its prerender is a 404 document. The layout's
// sidebar fails beside it for "missing-broken".
export const revalidate = 60;

export function generateStaticParams() {
  return [{ slug: "missing" }, { slug: "missing-broken" }];
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  if (slug.startsWith("missing")) notFound();
  return <p data-testid="post">post {slug}</p>;
}
