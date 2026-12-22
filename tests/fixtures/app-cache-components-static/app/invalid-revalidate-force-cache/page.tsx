import { Suspense } from "react";

// A force-cache fetch whose `next.revalidate` Next.js rejects. Next.js
// validates the value on its own, so the fetch throws "Invalid revalidate
// value" whatever its cache mode, and the page is never stored.
async function Data() {
  const response = await fetch("data:text/plain,invalid-revalidate-force-cache-value", {
    cache: "force-cache",
    next: { revalidate: -1 },
  });
  return <p id="data">{await response.text()}</p>;
}

export default function InvalidRevalidateForceCachePage() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Data />
    </Suspense>
  );
}
