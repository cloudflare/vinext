import { after } from "next/server";
import { setTimeout } from "node:timers/promises";

export const dynamic = "error";

// after() work that succeeds leaves the page prerendered.
export default function Index() {
  after(async () => {
    await setTimeout(100);
  });
  return <div>Page with after()</div>;
}
