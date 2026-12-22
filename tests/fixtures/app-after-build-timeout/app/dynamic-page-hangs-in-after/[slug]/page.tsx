import { after } from "next/server";

// A dynamic route's prerendered path whose after() work never settles. Like
// Next.js' export (export/utils.ts getExportPathPageKey), the build's retry
// messages and error name both the route and the path.
export function generateStaticParams() {
  return [{ slug: "a" }];
}

export default async function Page(props: { params: Promise<{ slug: string }> }) {
  const params = await props.params;
  after(() => new Promise<never>(() => {}));
  return <div>Slug: {params.slug}</div>;
}
