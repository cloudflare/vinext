import { cacheLife } from "next/cache";

// Two routes read this entry: one prerender fills it and the other reads the
// filled entry or joins the fill, whichever runs first.
export async function getShortLivedValue() {
  "use cache";
  cacheLife("seconds");
  return "short-lived value";
}
