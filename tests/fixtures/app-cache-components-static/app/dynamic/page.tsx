import { cookies } from "next/headers";
import { Suspense } from "react";

// Reads a request API, so it is never stored.
async function Theme() {
  const theme = (await cookies()).get("theme")?.value ?? "none";
  return <p id="theme">theme: {theme}</p>;
}

export default function DynamicPage() {
  return (
    <Suspense fallback={<p>loading</p>}>
      <Theme />
    </Suspense>
  );
}
