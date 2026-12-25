import type { MetadataRoute } from "next";
import { after } from "next/server";
import { setTimeout } from "node:timers/promises";

// A metadata route is a route handler, which Next.js' export
// (export/routes/app-route.ts) fails the same way when its after() work throws.
export default function robots(): MetadataRoute.Robots {
  after(async () => {
    await setTimeout(500);
    throw new Error('My cool error thrown inside after on route "/robots.txt"');
  });
  return { rules: { userAgent: "*", allow: "/" } };
}
