import { Suspense } from "react";
import { ClientIO } from "./client";

export default function Page() {
  return (
    <main>
      <Suspense fallback={<p>client io loading</p>}>
        <ClientIO />
      </Suspense>
    </main>
  );
}
