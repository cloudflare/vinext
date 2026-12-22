// The App Router counterpart of pages-router/pages/blog/[slug].tsx, ported
// from Next.js: test/e2e/prerender-native-module/pages/blog/[slug].js
import { fileURLToPath } from "node:url";
import { open } from "native-addon-wrapper";
import nativeAddon from "native-addon";

export const dynamicParams = false;

export function generateStaticParams() {
  return [{ slug: "first" }, { slug: "second" }];
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  // The dev test runs from the repository root, so locate the data beside the app.
  const dataPath = fileURLToPath(new URL("../../../users.json", import.meta.url));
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
