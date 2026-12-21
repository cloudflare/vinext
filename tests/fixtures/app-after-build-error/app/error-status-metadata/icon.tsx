import { after } from "next/server";

// A route handler's 500 leaves it dynamic: Next.js' export
// (export/routes/app-route.ts) returns before it waits for the route's after()
// work, so work that never settles can't hold up the build.
export default function Icon(): Response {
  after(() => new Promise<never>(() => {}));
  after(new Promise<never>(() => {}));
  return new Response("Internal Server Error", { status: 500 });
}
