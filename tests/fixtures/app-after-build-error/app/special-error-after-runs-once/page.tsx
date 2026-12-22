// A special error's document embeds its boundary's payload, so the build
// fetches the page's own payload with a second, RSC request. Next.js renders
// the page once and runs its after() work once: this callback fails if it runs
// again.
import { after } from "next/server";
import { notFound } from "next/navigation";

let runs = 0;

export default function Page() {
  after(() => {
    runs += 1;
    if (runs > 1) {
      throw new Error('after() on route "/special-error-after-runs-once" ran more than once');
    }
  });
  notFound();
}
