import { setTimeout } from "node:timers/promises";
import { after } from "next/server";

export const dynamic = "force-dynamic";

// The server runs in the test's own process, which reads this marker.
const AFTER_DONE = Symbol.for("vinext.test.gracefulShutdown.afterDone");

// Its after() work settles well after the response is sent.
export function GET() {
  Reflect.set(globalThis, AFTER_DONE, false);
  after(async () => {
    await setTimeout(300);
    Reflect.set(globalThis, AFTER_DONE, true);
  });
  return Response.json({ hello: "world" });
}
