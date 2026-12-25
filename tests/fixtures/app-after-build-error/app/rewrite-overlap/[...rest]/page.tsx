// Lists `aliased`, which the test's next.config rewrites to a path the closed
// `[slug]` route rejects. vinext leaves that render to runtime, but this
// page's after() work still ran during the build, and Next.js, which exports
// the page directly, fails the build on its error.
import { after } from "next/server";

export function generateStaticParams() {
  return [{ rest: ["aliased"] }];
}

export default function Page() {
  after(() => {
    throw new Error('My cool error thrown inside after on route "/rewrite-overlap/[...rest]"');
  });
  return <p>Catch-all route</p>;
}
