import { headers } from "next/headers";

// A `dynamic = "error"` page that reads a request API. `next build` logs the
// prerender-error line, then only `Error: <message>`, without a stack.
export const dynamic = "error";

export default async function Page(): Promise<React.ReactNode> {
  await headers();
  return <p>never rendered</p>;
}
