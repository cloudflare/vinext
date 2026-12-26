import { cookies } from "next/headers";
import { Suspense } from "react";
import { testApiInPromisePassedToAfter, testRequestAPIs } from "../_lib/record";
import { submit } from "./actions";

export default function Page() {
  return (
    <main>
      <Suspense>
        <TestAfterIfCookieSet />
      </Suspense>
      <form action={submit}>
        <button type="submit">Submit</button>
      </form>
    </main>
  );
}

async function TestAfterIfCookieSet() {
  if ((await cookies()).get("rerender-after-action")) {
    testRequestAPIs("/server-action render");
    testApiInPromisePassedToAfter("/server-action render connection", "connection");
  }
  return null;
}
