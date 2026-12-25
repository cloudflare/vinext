import { after } from "next/server";
import { setTimeout } from "node:timers/promises";

// A route handler's 404 is stored: Next.js' export
// (export/routes/app-route.ts) waits for its after() work, so the failing task
// fails the build.
export default function Icon(): Response {
  after(async () => {
    await setTimeout(100);
    throw new Error('My cool error thrown inside after on route "/not-found-status-metadata/icon"');
  });
  return new Response("Not Found", { status: 404 });
}
