import { after } from "next/server";

// The root layout leaves /_not-found dynamic, so Next.js never runs this
// after() work at build. Every page's payload renders this component too,
// and the root layout leaves each page dynamic as well.
export default function NotFound() {
  after(() => {
    throw new Error("after() on the 404 page of a force-dynamic root layout must not run");
  });
  return <div>Not found with after()</div>;
}
