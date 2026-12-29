// No default export, and `dynamic = "force-dynamic"`: Next.js's build bails
// out of this page before checking it, but `output: "export"` rejects the
// route for its force-dynamic config. Dev still throws for the page.
export const dynamic = "force-dynamic";

export function generateStaticParams() {
  return [{ id: "1" }];
}
