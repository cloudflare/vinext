import { after } from "next/server";

// An error with Next.js' own redirect digest, not thrown by vinext's
// redirect(), is still a redirect: Next.js' exportAppPage catches it from
// executeAfter() as a dynamic usage error and leaves the page dynamic.
export default function Index() {
  after(() => {
    throw Object.assign(new Error("NEXT_REDIRECT"), {
      digest: "NEXT_REDIRECT;push;/page-after-succeeds;307;",
    });
  });
  return <div>Page whose after() throws Next.js' redirect digest</div>;
}
