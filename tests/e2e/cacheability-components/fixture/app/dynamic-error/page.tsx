import { headers } from "next/headers";

// A blocking route: with cacheComponents, the build requires a static shell
// unless the route opts out.
export const instant = false;

export default async function DynamicErrorPage() {
  await headers();
  throw new Error("dynamic route failed after request API use");
}
