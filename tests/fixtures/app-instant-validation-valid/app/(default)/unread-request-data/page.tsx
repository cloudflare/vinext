// Not in the Next.js fixture: request data the page never reads holds no part
// of the static shell up, as Next.js's prerender only waits on a hanging
// promise something awaits (`trackPromiseUsed` in
// server/dynamic-rendering-utils.ts). The shell still waits on a slow
// `unstable_cache` fill after those calls.
import { unstable_cache } from "next/cache";
import { cookies, headers } from "next/headers";
import { connection } from "next/server";

const getSlowValue = unstable_cache(async () => {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return "slow value";
}, ["unread-request-data"]);

export default async function Page() {
  void headers();
  void cookies();
  void connection();
  void fetch("http://127.0.0.1:9/unread", { cache: "no-store" });
  return (
    <main>
      <p>{await getSlowValue()}</p>
    </main>
  );
}
