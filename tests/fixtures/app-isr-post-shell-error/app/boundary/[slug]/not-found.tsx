import { Suspense } from "react";

const FAILING_BOUNDARY = Symbol.for("vinext.test.app-isr-post-shell-error.failingBoundary");

// Behind the boundary's Suspense shell. Its upstream fails while the test sets
// the flag. With "after-first-render", the first render succeeds and every
// later one fails, as a flaky upstream would: the page's own render renders
// this file once beside the page, before the 404 document renders it again.
// No error.tsx catches it.
async function BoundaryDetails() {
  await new Promise((resolve) => setTimeout(resolve, 50));
  const mode = Reflect.get(globalThis, FAILING_BOUNDARY);
  if (mode === "after-first-render") {
    Reflect.set(globalThis, FAILING_BOUNDARY, "failing");
  } else if (mode === "failing") {
    throw new Error("not-found details upstream failed");
  }
  return <span data-testid="boundary-details">details</span>;
}

export default function NotFound() {
  return (
    <div>
      <p data-testid="boundary-not-found">not found</p>
      <Suspense fallback={<p data-testid="boundary-loading">loading</p>}>
        <BoundaryDetails />
      </Suspense>
    </div>
  );
}
