import { headers } from "next/headers";

// A page without segment config that reads a request header and throws when
// it is missing. In Next.js the headers() call interrupts the prerender and
// leaves the page dynamic, so the build skips it; vinext's headers() returns
// empty headers during the prerender, and the build skips the error that
// follows.
export default async function Page(): Promise<React.ReactNode> {
  const user = (await headers()).get("x-user");
  if (user === null) throw new Error("boom from speculative page after headers()");
  return <p>{user}</p>;
}
