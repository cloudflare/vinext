// Not in the Next.js fixture: request data read inside <Suspense> leaves the
// static shell intact, so the route builds without `instant = false`.
import { Suspense } from "react";
import { cookies, headers } from "next/headers";
import { connection } from "next/server";

async function RequestData() {
  await connection();
  const cookieStore = await cookies();
  const headerList = await headers();
  return (
    <p>
      {cookieStore.size} cookies, {headerList.has("accept") ? "accepts" : "no accept"}
    </p>
  );
}

export default function Page() {
  return (
    <main>
      <p>The shell is static.</p>
      <Suspense fallback={<p>Loading...</p>}>
        <RequestData />
      </Suspense>
    </main>
  );
}
