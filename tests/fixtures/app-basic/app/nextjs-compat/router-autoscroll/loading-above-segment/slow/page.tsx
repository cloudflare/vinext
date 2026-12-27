import { connection } from "next/server";

// Ported from Next.js:
// test/e2e/app-dir/router-autoscroll/app/loading-above-segment/slow/page.tsx
export default async function SlowPage() {
  await connection();
  await new Promise((resolve) => setTimeout(resolve, 2000));
  return (
    <>
      <div id="slow-page">Slow page</div>
      {Array.from({ length: 500 }, (_, index) => (
        <div key={index}>{index}</div>
      ))}
      <div id="hash-target">Hash target</div>
      {Array.from({ length: 500 }, (_, index) => (
        <div key={`after-${index}`}>{index}</div>
      ))}
    </>
  );
}
