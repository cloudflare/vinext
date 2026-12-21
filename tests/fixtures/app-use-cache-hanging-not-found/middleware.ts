// A fetch with no cache config moves a Next.js render into its Dynamic stage,
// where a "use cache" fill arms no timeout. Middleware's fetch belongs to the
// middleware, not to the not-found render that follows it: that render's
// hanging fill still times out in dev.
export async function middleware() {
  await (await fetch("data:text/plain,middleware-value")).text();
}

export const config = { matcher: "/missing-after-middleware-fetch" };
