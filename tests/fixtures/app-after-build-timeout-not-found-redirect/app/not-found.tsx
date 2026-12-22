import { after } from "next/server";
import { redirect } from "next/navigation";

// The 404 page's after() work outlasts staticPageGenerationTimeout (1 s in
// tests/after-build-error.test.ts) on its first render, and every later render
// redirects. A redirect is the page's own special error, not a failure, so the
// retry stops there, even when next.config puts the build's render-error
// header name on the response. The app has no pages, since every page's
// payload renders this component too.
let renders = 0;

export default function NotFound() {
  renders += 1;
  if (renders > 1) redirect("/target");
  after(() => new Promise<void>((resolve) => setTimeout(resolve, 3_000)));
  return <div>Not found that is slow once, then redirects</div>;
}
