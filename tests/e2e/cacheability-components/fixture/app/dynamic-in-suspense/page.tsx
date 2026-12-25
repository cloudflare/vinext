import { headers } from "next/headers";
import { Suspense } from "react";

async function LateRequestValue() {
  // Streams after the shell: the request API is read only once other work
  // settles, as a component that awaits data first does.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const value = (await headers()).get("user-agent");
  return <p>{value ? "has-user-agent" : "no-user-agent"}</p>;
}

export default function DynamicInSuspensePage() {
  return (
    <main>
      <h1>shell</h1>
      <Suspense fallback={<p>loading</p>}>
        <LateRequestValue />
      </Suspense>
    </main>
  );
}
