import { Suspense } from "react";
import { connection } from "next/server";
import { ClientStages } from "./stages";

async function Dynamic() {
  await connection();
  return <ClientStages />;
}

export default function Page() {
  return (
    <main>
      <Suspense fallback={<p>client stages loading</p>}>
        <Dynamic />
      </Suspense>
    </main>
  );
}
