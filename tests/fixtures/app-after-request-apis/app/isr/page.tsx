// An ISR page: once stale, a request serves it and regenerates it in the
// background, and the regeneration's after() work runs in its after phase.
import { testRequestAPIs } from "../_lib/record";

export const revalidate = 1;

export default async function Page() {
  testRequestAPIs("/isr");
  return <p>isr</p>;
}
