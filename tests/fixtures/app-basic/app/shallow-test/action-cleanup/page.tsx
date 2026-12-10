import { cookies } from "next/headers";
import { ActionCleanup } from "./client";

const COOKIE = "shallow-action-cleanup";

async function finish() {
  "use server";

  (await cookies()).set(COOKIE, "1");
}

/**
 * The Server Action's re-render replaces a component whose layout effect
 * cleanup writes `?q=cleanup` while the action's tree commits, with a
 * component that suspends on that query.
 */
export default async function ShallowActionCleanupPage() {
  const done = (await cookies()).get(COOKIE)?.value === "1";
  return (
    <>
      <ActionCleanup done={done} />
      <form action={finish}>
        <button type="submit" data-testid="action-cleanup-submit">
          finish
        </button>
      </form>
    </>
  );
}
