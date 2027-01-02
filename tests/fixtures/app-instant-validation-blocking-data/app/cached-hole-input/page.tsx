// The uncached data opens before the "use cache" call that takes it as an
// argument: the call's arguments never encode, so the build mustn't wait on it.
import { connection } from "next/server";

async function getCachedAfter(input: Promise<void>) {
  "use cache";
  await input;
  return "cached value";
}

export default async function Page() {
  const live = connection();
  return <main>Blocks on uncached data passed to a cache: {await getCachedAfter(live)}</main>;
}
