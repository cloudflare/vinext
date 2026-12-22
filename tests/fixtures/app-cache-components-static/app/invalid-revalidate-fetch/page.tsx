import { Suspense } from "react";

// A fetch whose `next.revalidate` Next.js rejects: it throws "Invalid
// revalidate value" (`validateRevalidate`) inside the boundary, so the page is
// never stored.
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
