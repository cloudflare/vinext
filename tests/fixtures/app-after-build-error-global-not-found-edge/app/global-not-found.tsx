// Next.js ignores a runtime export in global-not-found: /_not-found still
// builds as a Node page and is prerendered
// (test/production/segment-config-precedence/segment-config-precedence-global-not-found.test.ts).
// So the build runs this after() work, and its error fails the build.
import { after } from "next/server";

export const runtime = "edge";

export default function GlobalNotFound() {
  after(() => {
    throw new Error('My cool error thrown inside after on route "/_not-found"');
  });
  return (
    <html lang="en">
      <body>Global not found with after()</body>
    </html>
  );
}
