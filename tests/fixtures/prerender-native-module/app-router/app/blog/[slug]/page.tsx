// The App Router counterpart of pages-router/pages/blog/[slug].tsx, ported
// from Next.js: test/e2e/prerender-native-module/pages/blog/[slug].js
import path from "node:path";
import { open } from "native-addon-wrapper";
import nativeAddon from "native-addon";

// As upstream's `getStaticPaths`: only /blog/first is prerendered, and
// /blog/second renders on request (`dynamicParams` defaults to true).
export function generateStaticParams() {
  return [{ slug: "first" }];
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const dataPath = path.join(process.cwd(), "users.json");
  const db = await open({ filename: dataPath, driver: nativeAddon });
  const users = await db.all();
  const props = {
    users,
    contextAware: db.contextAware,
    blog: true,
    params: await params,
  };
  return (
    <>
      <p id="blog">blog page</p>
      <p id="props">{JSON.stringify(props)}</p>
    </>
  );
}
