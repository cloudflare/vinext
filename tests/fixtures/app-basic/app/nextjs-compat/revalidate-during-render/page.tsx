import { revalidatePath, revalidateTag } from "next/cache";
import { after } from "next/server";

// Next.js rejects revalidation while a page renders, but its `after()`
// callbacks run in the `after` phase and may revalidate.
// Next.js: revalidate() in packages/next/src/server/web/spec-extension/revalidate.ts
export const dynamic = "force-dynamic";

// What the previous request's after() callback saw.
let afterOutcome = "pending";

function message(run: () => unknown): string {
  try {
    run();
    return "allowed";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export default function RevalidateDuringRenderPage() {
  const tag = message(() => revalidateTag("nextjs-compat-revalidate-during-render", "max"));
  const path = message(() => revalidatePath("/nextjs-compat/revalidate-during-render"));
  after(() => {
    afterOutcome = message(() =>
      revalidateTag("nextjs-compat-revalidate-during-render-after", "max"),
    );
  });
  return (
    <main>
      <p id="revalidate-tag">{tag}</p>
      <p id="revalidate-path">{path}</p>
      <p id="after">{afterOutcome}</p>
    </main>
  );
}
