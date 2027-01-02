import { connection } from "next/server";
import { Suspense } from "react";

async function Live() {
  await connection();
  return <p>Live</p>;
}

// A hole inside <Suspense> opens the Flight render's quiet window early. The
// Flight render may be aborted before SSR starts the HTML render, which still
// validates on its own.
export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <Suspense fallback={null}>
        <Live />
      </Suspense>
      {children}
    </>
  );
}
