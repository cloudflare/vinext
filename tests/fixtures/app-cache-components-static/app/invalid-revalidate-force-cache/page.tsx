import { Suspense } from "react";

// A force-cache fetch whose `next.revalidate` Next.js rejects. Next.js
// validates the value on its own and throws "Invalid revalidate value", so the
// cache mode doesn't make it a valid cache config and the page is never stored.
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
