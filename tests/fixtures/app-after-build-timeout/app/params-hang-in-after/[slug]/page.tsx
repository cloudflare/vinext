import { after } from "next/server";

// generateStaticParams' after() work never settles: the build gives up on it
// after staticPageGenerationTimeout instead of hanging.
export function generateStaticParams() {
  after(new Promise<never>(() => {}));
  return [{ slug: "a" }];
}

export default async function Page(props: { params: Promise<{ slug: string }> }) {
  const params = await props.params;
  return <div>Slug: {params.slug}</div>;
}
