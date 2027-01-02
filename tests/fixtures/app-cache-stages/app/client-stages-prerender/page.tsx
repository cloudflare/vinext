import { Suspense } from "react";
import { ClientStages } from "./stages";

export default function Page() {
  return (
    <main>
      <Suspense fallback={<p>client stages loading</p>}>
        <ClientStages />
      </Suspense>
    </main>
  );
}
