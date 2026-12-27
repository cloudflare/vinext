// An ISR page whose listed paths are prerendered at build. The "broken" path
// fails after the shell has flushed, as an upstream fetch that rejects would.
// No error.tsx catches it.
export const revalidate = 60;

export function generateStaticParams() {
  return [{ slug: "ok" }, { slug: "broken" }];
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (slug === "broken") {
    throw new Error(`upstream failed for ${slug}`);
  }
  return <p data-testid="post">post {slug}</p>;
}
