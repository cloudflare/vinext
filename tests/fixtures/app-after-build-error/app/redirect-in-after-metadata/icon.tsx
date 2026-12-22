import { after } from "next/server";
import { redirect } from "next/navigation";

// Next.js' exportAppRoute catches `isDynamicUsageError` from executeAfter()
// and leaves the route dynamic (export/routes/app-route.ts).
export default function Icon(): Response {
  after(() => {
    redirect("/page-after-succeeds");
  });
  return new Response("icon", { headers: { "Content-Type": "image/png" } });
}
