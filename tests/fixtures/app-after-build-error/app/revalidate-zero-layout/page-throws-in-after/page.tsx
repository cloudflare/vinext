// Left dynamic by its layout's `revalidate = 0`, so its after() work never
// runs at build, as in Next.js.
import { after } from "next/server";

export default function Page() {
  after(() => {
    throw new Error('after() on route "/revalidate-zero-layout/page-throws-in-after" must not run');
  });
  return <div>revalidate = 0 page with after()</div>;
}
