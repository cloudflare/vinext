// Ported from Next.js: test/e2e/app-dir/next-after-app-static/generate-static-params-error/app/callback/[myParam]/page.tsx
// https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/next-after-app-static/generate-static-params-error/app/callback/%5BmyParam%5D/page.tsx
import { after } from "next/server";
import { setTimeout } from "node:timers/promises";

export function generateStaticParams() {
  after(async () => {
    await setTimeout(500);
    throw new Error('My cool error thrown inside after on route "/callback/[myParam]"');
  });
  return [{ myParam: "a" }, { myParam: "b" }, { myParam: "c" }];
}

export default async function Page(props: { params: Promise<{ myParam: string }> }) {
  const params = await props.params;
  return <div>Param: {params.myParam}</div>;
}
