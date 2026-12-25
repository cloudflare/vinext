import { after } from "next/server";
import { setTimeout } from "node:timers/promises";

// The route's own no-store header doesn't make it dynamic: Next.js' export
// (export/routes/app-route.ts) stores its response and still waits for its
// after() work, so the failing task fails the build.
export default function Icon(): Response {
  after(async () => {
    await setTimeout(100);
    throw new Error('My cool error thrown inside after on route "/no-store-metadata/icon"');
  });
  return new Response('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>', {
    headers: { "cache-control": "no-store", "content-type": "image/svg+xml" },
  });
}
