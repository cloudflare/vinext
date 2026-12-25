// A short-lived entry that rejects is left out of the static shell too, so
// catching its error can't complete the shell.
import { cacheLife } from "next/cache";

async function getFailingValue(): Promise<string> {
  "use cache";
  cacheLife("seconds");
  throw new Error("failed to load");
}

export default async function Page() {
  let value: string;
  try {
    value = await getFailingValue();
  } catch {
    value = "fallback value";
  }
  return <main>Blocks on a short-lived cache that rejects: {value}</main>;
}
