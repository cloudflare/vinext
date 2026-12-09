import type { NextRequest } from "next/server";

import { getSentinelValue } from "../../getSentinelValue";

// cloudflare/vinext#4686: Next.js 16.4.6 gives the handler one task to
// respond, so a setImmediate makes it dynamic. Prerendering it came after
// 16.4.6 (vercel/next.js#101593).
export async function GET(request: NextRequest) {
  await new Promise((r) => setImmediate(r));
  const response = JSON.stringify({
    value: getSentinelValue(),
    message: "immediate",
  });
  return new Response(response);
}
