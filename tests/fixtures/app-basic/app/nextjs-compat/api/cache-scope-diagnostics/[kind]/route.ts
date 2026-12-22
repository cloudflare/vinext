import { cacheLife, cacheTag, revalidatePath, revalidateTag, unstable_cache } from "next/cache";
import { cookies, draftMode, headers } from "next/headers";
import { connection, type NextRequest } from "next/server";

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

async function revalidateTagInUseCache() {
  "use cache";
  revalidateTag("nextjs-compat-cache-scope-diagnostics", "max");
  return "revalidated";
}

const revalidatePathInUnstableCache = unstable_cache(async () => {
  revalidatePath("/nextjs-compat");
  return "revalidated";
}, ["nextjs-compat-cache-scope-diagnostics-revalidate-path"]);

const cacheLifeInUnstableCache = unstable_cache(async () => {
  cacheLife("hours");
  return "configured";
}, ["nextjs-compat-cache-scope-diagnostics-cache-life"]);

// Set by GET before the call: reading `request` through a module variable
// keeps it out of the cached function's arguments, which can't hold it.
let readRequest: () => unknown = () => undefined;

async function requestUrlInPrivateCache() {
  "use cache: private";
  return String(readRequest());
}

// Next.js throws a Route Handler request read without recording it on the
// cache scope, so a private cached function that catches it still returns.
async function requestUrlCaughtInPrivateCache() {
  "use cache: private";
  try {
    return String(readRequest());
  } catch {
    return "fallback";
  }
}

// Next.js keeps the first violation a cached function catches
// (`workStore.invalidDynamicUsageError ??= error`), and rejects the fill with it.
async function twoCaughtViolationsInPrivateCache() {
  "use cache: private";
  try {
    await connection();
  } catch {}
  try {
    (await draftMode()).enable();
  } catch {}
  return "caught";
}

async function message(run: () => Promise<unknown>) {
  try {
    await run();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function GET(request: NextRequest) {
  readRequest = () => request.url;
  return Response.json({
    headersInUseCache: await message(headersInUseCache),
    cookiesInUseCache: await message(cookiesInUseCache),
    connectionInUnstableCache: await message(connectionInUnstableCache),
    connectionInPrivateCache: await message(connectionInPrivateCache),
    draftModeEnableInUseCache: await message(draftModeEnableInUseCache),
    privateCacheInUnstableCache: await message(privateCacheInUnstableCache),
    requestUrlInPrivateCache: await message(requestUrlInPrivateCache),
    requestUrlCaughtInPrivateCache: await requestUrlCaughtInPrivateCache().catch((error: unknown) =>
      error instanceof Error ? error.message : String(error),
    ),
    twoCaughtViolationsInPrivateCache: await message(twoCaughtViolationsInPrivateCache),
    revalidateTagInUseCache: await message(revalidateTagInUseCache),
    revalidatePathInUnstableCache: await message(revalidatePathInUnstableCache),
    // A Route Handler runs outside a cache scope.
    cacheTagInRouteHandler: await message(async () => cacheTag("nextjs-compat")),
    cacheLifeInUnstableCache: await message(cacheLifeInUnstableCache),
  });
}
