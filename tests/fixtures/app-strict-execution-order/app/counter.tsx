"use client";

import { lazy, Suspense, useState } from "react";

// `details` imports `label` back from this module. Under Rolldown's
// strictExecutionOrder, this module then shares the chunk of its client
// reference registration, which exports bindings to the `details` chunk.
const Details = lazy(() => import("./details"));

export const label = "count";

export function Counter({ id }: { id: string }) {
  const [count, setCount] = useState(0);
  return (
    <div>
      <button data-testid={id} onClick={() => setCount((value) => value + 1)}>
        {label} {count}
      </button>
      {count > 0 ? (
        <Suspense fallback={null}>
          <Details />
        </Suspense>
      ) : null}
    </div>
  );
}
