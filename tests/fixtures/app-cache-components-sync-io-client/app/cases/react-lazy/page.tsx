import { Suspense } from "react";

import { SlowReactLazy } from "./client";

// A React.lazy() module is waited for too, as Next.js tracks every server
// import().
export default function Page() {
  return (
    <Suspense fallback={<span id="react-lazy-loading">Loading...</span>}>
      <SlowReactLazy />
    </Suspense>
  );
}
