// Ported from Next.js test/e2e/app-dir/use-cache/app/(dynamic)/revalidate-and-redirect/redirect/page.tsx.
// Used by E2E: app-router-prod/use-cache-revalidate-and-redirect.spec.ts
import { revalidatePath, updateTag } from "next/cache";
import { redirect } from "next/navigation";
import { TAG } from "../lagging-store";

export default function Page() {
  return (
    <form>
      <button
        id="revalidate-tag-redirect"
        formAction={async () => {
          "use server";

          updateTag(TAG);
          redirect("/use-cache-revalidate-and-redirect");
        }}
      >
        Revalidate tag and redirect
      </button>{" "}
      <button
        id="revalidate-path-redirect"
        formAction={async () => {
          "use server";

          revalidatePath("/use-cache-revalidate-and-redirect");
          redirect("/use-cache-revalidate-and-redirect");
        }}
      >
        Revalidate path and redirect
      </button>
    </form>
  );
}
