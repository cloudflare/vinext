// Like /special-error-after-runs-once, with after(promise): the build renders
// the page a second time for its RSC payload, and the promise that render
// passes to after() rejects. Next.js renders the page once, so the second
// render's after() work must not fail the build.
import { after } from "next/server";
import { notFound } from "next/navigation";

let runs = 0;

export default function Page() {
  runs += 1;
  const run = runs;
  after(
    (async () => {
      if (run > 1) {
        throw new Error(
          'after() promise on route "/special-error-after-promise-runs-once" ran more than once',
        );
      }
    })(),
  );
  notFound();
}
