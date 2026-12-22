// An ISR page. A slug starting with "broken" fails after the shell has
// flushed, as an upstream fetch that rejects would. No error.tsx catches it.
export const revalidate = 60;

// No path is prerendered; each is rendered and stored on its first request.
export function generateStaticParams() {
  return [];
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (slug.startsWith("broken")) {
    throw new Error(`upstream failed for ${slug}`);
  }
  return <p data-testid="post">post {slug}</p>;
}
