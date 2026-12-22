// Ported from Next.js: test/e2e/app-dir/next-after-app-api-usage/app/request-apis/helpers.js
// and app/request-apis-in-promise/common.ts. Records, per test case, what each
// request API did inside after(), so the test reads it from /results instead
// of the server's logs.
import { io } from "next/cache";
import { cookies, headers } from "next/headers";
import { after, connection } from "next/server";

type Results = Record<string, Record<string, string>>;

type Release = { promise: Promise<void>; resolve: () => void };

declare global {
  var __vinextAfterRequestApiResults: Results | undefined;
  var __vinextAfterRequestApiReleases: Map<string, Release> | undefined;
}

export function getResults(): Results {
  globalThis.__vinextAfterRequestApiResults ??= {};
  return globalThis.__vinextAfterRequestApiResults;
}

function record(context: string, label: string, outcome: string) {
  const results = getResults();
  (results[context] ??= {})[label] = outcome;
}

async function attempt(context: string, label: string, call: () => Promise<unknown>) {
  try {
    await call();
    record(context, label, "ok");
  } catch (err) {
    record(context, label, `error: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const APIS: Record<string, () => Promise<unknown>> = {
  headers: () => headers(),
  cookies: () => cookies(),
  connection: () => connection(),
  io: () => io(),
};

/** after() callbacks, and nested ones, that call headers(), cookies() and connection(). */
export function testRequestAPIs(context: string) {
  for (const name of ["headers", "cookies", "connection"]) {
    const call = APIS[name]!;
    after(() => attempt(context, `${name}()`, call));
    after(() => after(() => attempt(context, `nested ${name}()`, call)));
  }
}

/**
 * after() callbacks that call each API without awaiting it, to see whether it
 * throws before returning: Next.js's do, so the rest of the callback never runs.
 */
export function testRequestAPIsCalledSync(context: string) {
  for (const [name, call] of Object.entries(APIS)) {
    after(() => {
      try {
        void call().catch(() => {});
        record(context, `${name}()`, "returned");
      } catch (err) {
        record(context, `${name}()`, `threw: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
  }
}

function getRelease(context: string): Release {
  const releases = (globalThis.__vinextAfterRequestApiReleases ??= new Map());
  let release = releases.get(context);
  if (!release) {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => (resolve = done));
    release = { promise, resolve };
    releases.set(context, release);
  }
  return release;
}

/** Called by /release once the test has read the response that scheduled `context`. */
export function release(context: string) {
  getRelease(context).resolve();
}

/**
 * A promise passed to after() that calls `apiName` once the response is sent.
 * Next.js's test waits a second; this one waits for the test to release it,
 * after it has read the response.
 */
export function testApiInPromisePassedToAfter(context: string, apiName: string) {
  const call = APIS[apiName];
  if (!call) throw new Error(`Invalid api: ${apiName}`);
  const longRunning = async () => {
    await getRelease(context).promise;
    globalThis.__vinextAfterRequestApiReleases?.delete(context);
    await attempt(context, `${apiName}() promise`, call);
    after(() => attempt(context, `${apiName}() nested after`, call));
  };
  after(longRunning());
}
