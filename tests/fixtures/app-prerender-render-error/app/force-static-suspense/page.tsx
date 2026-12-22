import { Suspense } from "react";

// A static page whose error is thrown inside Suspense, after the shell has
// rendered. `next build` fails for it too.
export const dynamic = "force-static";

async function Thrower(): Promise<React.ReactNode> {
  await new Promise((resolve) => setTimeout(resolve, 10));
  throw new Error("boom from force-static page after the shell");
}

export default function Page(): React.ReactNode {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Thrower />
    </Suspense>
  );
}
