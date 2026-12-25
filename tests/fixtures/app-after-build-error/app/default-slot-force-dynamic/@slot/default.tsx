// A static page's unmatched slot default: Next.js' build prerenders the page
// and awaits its after() work, so this error fails the build.
import { after } from "next/server";

export default function SlotDefault() {
  after(() => {
    throw new Error('My cool error thrown inside after on route "/default-slot-force-dynamic"');
  });
  return <div>slot default</div>;
}
