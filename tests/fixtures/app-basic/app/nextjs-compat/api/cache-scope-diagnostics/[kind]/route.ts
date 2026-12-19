import { unstable_cache } from "next/cache";
import { cookies, draftMode, headers } from "next/headers";
import { connection } from "next/server";

// Each misuse happens inside a cache scope and is caught outside it, so the
// handler can report the diagnostic Next.js would show for it. The dynamic
// segment checks the message names the route, not the requested pathname.
// Message templates: packages/next/src/server/use-cache/use-cache-messages.ts
// (vercel/next.js#94300).

async function headersInUseCache() {
  "use cache";
  return (await headers()).get("authorization");
}

async function cookiesInUseCache() {
  "use cache";
  return (await cookies()).get("session")?.value;
}

const connectionInUnstableCache = unstable_cache(async () => {
  await connection();
  return "connected";
}, ["nextjs-compat-cache-scope-diagnostics-connection"]);

async function connectionInPrivateCache() {
  "use cache: private";
  await connection();
  return "connected";
}

async function draftModeEnableInUseCache() {
  "use cache";
  (await draftMode()).enable();
  return "enabled";
}

async function privateCache() {
  "use cache: private";
  return "private";
}

const privateCacheInUnstableCache = unstable_cache(
  async () => privateCache(),
  ["nextjs-compat-cache-scope-diagnostics-private"],
);

async function message(run: () => Promise<unknown>) {
  try {
    await run();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function GET() {
  return Response.json({
    headersInUseCache: await message(headersInUseCache),
    cookiesInUseCache: await message(cookiesInUseCache),
    connectionInUnstableCache: await message(connectionInUnstableCache),
    connectionInPrivateCache: await message(connectionInPrivateCache),
    draftModeEnableInUseCache: await message(draftModeEnableInUseCache),
    privateCacheInUnstableCache: await message(privateCacheInUnstableCache),
  });
}
