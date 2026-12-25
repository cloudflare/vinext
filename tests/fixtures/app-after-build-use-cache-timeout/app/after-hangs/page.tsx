import { after } from "next/server";

async function getCachedData(): Promise<string> {
  "use cache";

  // A cache fill that never completes, so the prerender times it out.
  await new Promise<void>(() => {});

  return "data";
}

async function Cached() {
  const data = await getCachedData();
  return <p>{data}</p>;
}

// The timed-out fill fails the render, and Next.js' export throws its error
// before it awaits executeAfter() (export/routes/app-page.ts), so this after()
// work, which never settles, can't hold up the build.
export default function Page() {
  after(() => new Promise<never>(() => {}));
  after(new Promise<never>(() => {}));
  return <Cached />;
}
