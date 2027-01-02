import { Suspense } from "react";

import { Time } from "./time";

export function generateStaticParams() {
  return [{ locale: "en", slug: "hello" }];
}

async function Slug({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  return <p id="slug">{slug}</p>;
}

export default function Page({ params }: { params: Promise<{ slug: string }> }) {
  return (
    <main>
      <h1 id="shell">static shell</h1>
      <Suspense fallback={<p id="slug-loading">loading</p>}>
        <Slug params={params} />
      </Suspense>
      {/* A Client Component's time read ends the shell's prerender there. */}
      <Suspense fallback={<p id="time-loading">loading time</p>}>
        <Time />
      </Suspense>
    </main>
  );
}
