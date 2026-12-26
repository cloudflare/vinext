// An ISR page whose regeneration the test makes fail after the shell has
// flushed, as an upstream that starts failing would. No error.tsx catches it.
export const revalidate = 1;

export function generateStaticParams() {
  return [];
}

const FAILING_SLUG = Symbol.for("vinext.test.app-isr-post-shell-error.failingSlug");

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  await new Promise((resolve) => setTimeout(resolve, 50));
  if (Reflect.get(globalThis, FAILING_SLUG) === slug) {
    throw new Error(`upstream failed for ${slug}`);
  }
  return <p data-testid="post">post {slug}</p>;
}
