import Link from "next/link";
import { connection } from "next/server";
import { Tabs } from "./tabs";

// Issue #5595: a page that changes its query with a raw history.replaceState,
// then navigates away and comes Back, must render the replaced query on its
// first render, as Next.js does.
export default async function ReplaceStateBackSearchParamsPage() {
  await connection();
  return (
    <>
      <Tabs />
      <Link href="/replace-state-back-search-params/b" prefetch={false} id="go-to-b">
        Go to B
      </Link>
    </>
  );
}
