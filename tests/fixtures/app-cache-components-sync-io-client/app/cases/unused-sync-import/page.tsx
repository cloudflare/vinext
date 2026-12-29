import { Suspense } from "react";

import { AfterIO } from "../client-io/client";
import { Starter } from "./starter";

// Never true, but not foldable at build time, so the import stays.
const showStarter =
  (globalThis as { __vinextShowStarter?: boolean }).__vinextShowStarter === true;

// A Client Component the route imports but this render doesn't name, whose
// module evaluates synchronously, isn't loaded, so the import its module
// would start doesn't hold up the end of the prerender, which the Client
// Component waiting on `io()` needs. Its stylesheet is still linked, as
// Next.js links a segment's CSS whether its Client Components render or not.
export default function Page() {
  return (
    <>
      {showStarter ? <Starter /> : null}
      <Suspense fallback={<span id="io-loading">Loading...</span>}>
        <AfterIO />
      </Suspense>
      <div id="page">static page</div>
    </>
  );
}
