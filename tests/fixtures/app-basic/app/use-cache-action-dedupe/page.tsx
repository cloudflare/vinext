// Ported from Next.js test/e2e/app-dir/use-cache/app/(dynamic)/action-dedupe/page.tsx
// (vercel/next.js#96726). Used by E2E: app-router-prod/use-cache-action-dedupe.spec.ts
import { cacheTag, updateTag } from "next/cache";
import { connection } from "next/server";
import { setTimeout } from "node:timers/promises";

let invocations = 0;
let lastActionRead = "none";

async function getData(params: { id: number }) {
  "use cache";
  cacheTag("use-cache-action-dedupe");
  return `${params.id}:${++invocations}`;
}

// Each call passes a fresh object literal so a React.cache memo misses on
// reference equality, and the delay puts the second call outside any in-flight
// dedupe window. Both calls therefore depend on a stored entry being reused.
async function readTwice() {
  const first = await getData({ id: 1 });
  await setTimeout(100);
  const second = await getData({ id: 1 });
  return { first, second };
}

export default async function Page() {
  await connection();

  const { first, second } = await readTwice();

  return (
    <div>
      <p id="first">{first}</p>
      <p id="second">{second}</p>
      <p id="action-read">{lastActionRead}</p>
      <form>
        <button
          id="revalidate"
          formAction={async () => {
            "use server";
            const { first: a1, second: a2 } = await readTwice();
            lastActionRead = `revalidate ${a1} ${a2}`;
            updateTag("use-cache-action-dedupe");
          }}
        >
          Read twice and revalidate
        </button>{" "}
        <button
          id="no-revalidate"
          formAction={async () => {
            "use server";
            const { first: a1, second: a2 } = await readTwice();
            lastActionRead = `plain ${a1} ${a2}`;
          }}
        >
          Read twice only
        </button>
      </form>
    </div>
  );
}
