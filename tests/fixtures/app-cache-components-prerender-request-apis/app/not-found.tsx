import { cookies } from "next/headers";
import { Suspense } from "react";

async function Visitor() {
  const visitor = (await cookies()).get("x-sentinel")?.value ?? "guest";
  return <p id="visitor">{visitor}</p>;
}

// The build prerenders the 404 page too, with its request API read under
// Suspense.
export default function NotFound() {
  return (
    <main>
      <h1 id="not-found">This page could not be found</h1>
      <Suspense fallback={<p>Loading visitor</p>}>
        <Visitor />
      </Suspense>
    </main>
  );
}
