// Ported from Next.js: test/e2e/prerender-native-module/pages/blog/[slug].js
// https://github.com/vercel/next.js/blob/canary/test/e2e/prerender-native-module/pages/blog/%5Bslug%5D.js
import { fileURLToPath } from "node:url";
import { open } from "native-addon-wrapper";
import nativeAddon from "native-addon";

export const getStaticProps = async ({ params }: { params: { slug: string } }) => {
  // The dev test runs from the repository root, so locate the data beside the app.
  const dataPath = fileURLToPath(new URL("../../users.json", import.meta.url));
  const db = await open({ filename: dataPath, driver: nativeAddon });
  const users = await db.all();
  return {
    props: {
      users,
      contextAware: db.contextAware,
      blog: true,
      params: params || null,
    },
  };
};

export const getStaticPaths = () => {
  return { paths: ["/blog/first", "/blog/second"], fallback: false };
};

export default function Page(props: Record<string, unknown>) {
  return (
    <>
      <p id="blog">blog page</p>
      <p id="props">{JSON.stringify(props)}</p>
    </>
  );
}
