import { Suspense } from "react";

// A fetch whose `next.revalidate` Next.js rejects ("Invalid revalidate value"
// from `validateRevalidate`). It isn't a cache config, so the page must not be
// stored whole.
async function Data() {
  const response = await fetch("data:text/plain,invalid-revalidate-value", {
    next: { revalidate: -1 },
  });
  return <p id="data">{await response.text()}</p>;
}

export default function InvalidRevalidateFetchPage() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Data />
    </Suspense>
  );
}
