import { Suspense } from "react";

export function generateStaticParams() {
  return [{ locale: "en", slug: "hello" }];
}

// The fetch has no cache config and runs before the param read, so it runs in
// the fallback shell's render too, inside the branch the shell leaves out.
async function Story({ params }: { params: Promise<{ slug: string }> }) {
  const label = await (await fetch("data:text/plain,story")).text();
  const { slug } = await params;
  return (
    <p id="story">
      {label}: {slug}
    </p>
  );
}

export default function Page({ params }: { params: Promise<{ slug: string }> }) {
  return (
    <main>
      <h1 id="news-shell">news shell</h1>
      <Suspense fallback={<p id="story-loading">loading</p>}>
        <Story params={params} />
      </Suspense>
    </main>
  );
}
