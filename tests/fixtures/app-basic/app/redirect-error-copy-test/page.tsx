import { redirect } from "next/navigation";
import { safeRedirectAction } from "./actions";
import { safeCall } from "./safe-call";

export const dynamic = "force-dynamic";

// A redirect thrown inside a library that checks it with its own copy of
// Next.js's isRedirectError must still redirect, in a render and in a Server
// Action.
export default async function RedirectErrorCopyTestPage({
  searchParams,
}: {
  searchParams: Promise<{ render?: string }>;
}) {
  const { render } = await searchParams;
  const result = render ? await safeCall(async () => redirect("/about")) : null;
  return (
    <main>
      <pre id="result">{JSON.stringify(result)}</pre>
      <form action={safeRedirectAction}>
        <button>Redirect</button>
      </form>
    </main>
  );
}
