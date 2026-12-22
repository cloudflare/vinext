import { after } from "next/server";

// generateStaticParams' after() work outlasts staticPageGenerationTimeout (1 s
// in tests/after-build-error.test.ts) but settles. Next.js awaits it without
// that bound (build/static-paths/app.ts), so the page still prerenders.
export function generateStaticParams() {
  after(new Promise<void>((resolve) => setTimeout(resolve, 2_000)));
  return [{ slug: "a" }];
}

export default async function Page(props: { params: Promise<{ slug: string }> }) {
  const params = await props.params;
  return <div>Slug: {params.slug}</div>;
}
