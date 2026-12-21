import { cacheLife } from "next/cache";
import { Suspense } from "react";

// Like `short-stale-cache`, but the cold call takes a moment, so the shell
// (with the Suspense fallback) streams before the short-stale entry resolves
// and makes the render dynamic.
async function getValue() {
  "use cache";
  cacheLife({ stale: 18, revalidate: 100, expire: 1000 });
  await new Promise((resolve) => setTimeout(resolve, 500));
  return "short-stale slow value";
}

async function Value() {
  return <p id="value">{await getValue()}</p>;
}

export default function ShortStaleSlowPage() {
  return (
    <Suspense fallback={<p id="fallback">loading</p>}>
      <Value />
    </Suspense>
  );
}
