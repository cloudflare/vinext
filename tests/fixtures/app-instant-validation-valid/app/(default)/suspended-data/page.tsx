// Not in the Next.js fixture: request data read inside <Suspense> leaves the
// static shell intact, so the route builds without `instant = false`. The page
// passes `searchParams` on without awaiting it, which doesn't block the shell.
import { Suspense } from "react";
import { cookies, headers } from "next/headers";
import { connection } from "next/server";

type SearchParams = Promise<Record<string, string | string[] | undefined>>;

async function RequestData({ searchParams }: { searchParams: SearchParams }) {
  await connection();
  const cookieStore = await cookies();
  const headerList = await headers();
  const query = await searchParams;
  return (
    <p>
      {cookieStore.size} cookies, {headerList.has("accept") ? "accepts" : "no accept"},{" "}
      {Object.keys(query).length} query params
    </p>
  );
}

export default function Page({ searchParams }: { searchParams: SearchParams }) {
  return (
    <main>
      <p>The shell is static.</p>
      <Suspense fallback={<p>Loading...</p>}>
        <RequestData searchParams={searchParams} />
      </Suspense>
    </main>
  );
}
