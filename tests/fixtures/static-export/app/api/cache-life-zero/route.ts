import { cacheLife } from "next/cache";

// An outermost "use cache" with `cacheLife({ revalidate: 0 })` makes the
// handler dynamic: Next.js's exportAppRoute collects `revalidate: 0` from it
// and the export writes no file.
export const revalidate = false;

async function getValue() {
  "use cache";
  cacheLife({ revalidate: 0, expire: 60 });
  return "cached value";
}

export async function GET() {
  return new Response(await getValue());
}
