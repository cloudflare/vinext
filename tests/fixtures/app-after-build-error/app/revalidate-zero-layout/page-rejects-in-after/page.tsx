// Left dynamic by its layout's `revalidate = 0`, as Next.js leaves it before
// any component renders. vinext still renders it at build, which starts the
// promise passed to after(), but its rejection must not fail the build.
import { after } from "next/server";

export default function Page() {
  after(
    (async () => {
      throw new Error(
        'after() promise on route "/revalidate-zero-layout/page-rejects-in-after" must not fail the build',
      );
    })(),
  );
  return <div>revalidate = 0 page with after(promise)</div>;
}
