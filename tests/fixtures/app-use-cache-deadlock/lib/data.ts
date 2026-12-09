import { dedupe } from "./dedupe";

// The page already stored its own call to this function under "k", so here
// the cache body awaits the promise of the call it is filling: it never ends.
export async function getData() {
  "use cache";
  return dedupe("k", async () => "data");
}
