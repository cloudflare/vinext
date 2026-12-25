// `force-dynamic` with generateStaticParams: Next.js still collects the
// params and exports each path, but createComponentTree throws
// DynamicServerError for the config before any component renders, so the
// page is left dynamic and its after() work never runs.
import { after } from "next/server";

export const dynamic = "force-dynamic";

export function generateStaticParams() {
  return [{ id: "a" }];
}

export default function Page() {
  after(() => {
    throw new Error('after() on route "/force-dynamic-page-throws-in-after/[id]" must not run');
  });
  return <div>force-dynamic page with after()</div>;
}
