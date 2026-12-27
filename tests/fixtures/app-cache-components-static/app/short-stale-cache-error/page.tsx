import { cacheLife } from "next/cache";
import { Suspense } from "react";

// A short-stale entry whose function rejects. Next.js stores the errored
// stream as an entry with its life and still leaves it out of prerenders, so a
// page that catches the rejection and renders fallback content stays dynamic.
async function getValue(): Promise<string> {
  "use cache";
  cacheLife({ stale: 18, revalidate: 100, expire: 1000 });
  throw new Error("short-stale failure");
}

async function Value() {
  let value: string;
  try {
    value = await getValue();
  } catch {
    value = "short-stale error fallback";
  }
  return <p id="value">{value}</p>;
}

export default function ShortStaleErrorPage() {
  return (
    <Suspense fallback={<p id="fallback">loading</p>}>
      <Value />
    </Suspense>
  );
}
