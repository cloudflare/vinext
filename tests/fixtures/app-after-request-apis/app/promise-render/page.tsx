// Ported from Next.js: test/e2e/app-dir/next-after-app-api-usage/app/request-apis-in-promise/render/page.tsx
import { testApiInPromisePassedToAfter } from "../_lib/record";

export default async function Page({ searchParams }: { searchParams: Promise<{ api?: string }> }) {
  const { api } = await searchParams;
  testApiInPromisePassedToAfter(`/promise-render ${api}`, api!);
  return <p>promise-render</p>;
}
