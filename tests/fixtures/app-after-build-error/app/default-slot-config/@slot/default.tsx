// `revalidate = 0` in an unmatched slot's default: Next.js' createComponentTree
// throws DynamicServerError on it during the build's prerender, before any
// component renders, so this after() work never runs.
import { after } from "next/server";

export const revalidate = 0;

export default function SlotDefault() {
  after(() => {
    throw new Error('after() on route "/default-slot-config" must not run');
  });
  return <div>slot default with revalidate = 0</div>;
}
