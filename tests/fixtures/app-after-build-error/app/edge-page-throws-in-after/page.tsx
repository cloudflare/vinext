// Next.js' build marks an edge-runtime page neither static nor SSG
// (build/index.ts), so it is never exported and its after() work never runs.
import { after } from "next/server";

export const runtime = "edge";

export default function Page() {
  after(() => {
    throw new Error('after() on route "/edge-page-throws-in-after" must not run');
  });
  return <div>edge page with after()</div>;
}
