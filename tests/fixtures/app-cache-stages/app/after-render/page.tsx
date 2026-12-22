import { Suspense } from "react";
import { navigation, prefetch } from "next/cache";
import { after, connection } from "next/server";

declare global {
  var __vinextCacheStagesAfterResults: Record<string, string> | undefined;
}

// Like Next.js, navigation() and prefetch() throw in the after() work of a
// page render (packages/next/src/server/request/cache-stages.ts).
async function Content() {
  await connection();
  for (const [name, call] of [
    ["prefetch()", prefetch],
    ["navigation()", navigation],
  ] as const) {
    after(async () => {
      const results = (globalThis.__vinextCacheStagesAfterResults ??= {});
      try {
        await call();
        results[name] = "ok";
      } catch (err) {
        results[name] = `error: ${err instanceof Error ? err.message : String(err)}`;
      }
    });
  }
  return <p>after-render</p>;
}

export default function Page() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Content />
    </Suspense>
  );
}
