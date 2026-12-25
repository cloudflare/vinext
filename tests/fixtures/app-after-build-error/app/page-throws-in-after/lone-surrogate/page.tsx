import { after } from "next/server";

export const dynamic = "error";

// A message encodeURIComponent() can't encode (a lone surrogate) still fails
// the build with the message.
export default function Index() {
  after(() => {
    throw new Error(
      `My cool error thrown inside after on route "/page-throws-in-after/lone-surrogate" ${String.fromCharCode(0xd800)}`,
    );
  });
  return <div>Page with after()</div>;
}
