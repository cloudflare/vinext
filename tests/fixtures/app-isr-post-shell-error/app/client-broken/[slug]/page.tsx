// An ISR page whose client component throws during SSR after the shell has
// flushed. No error.tsx catches it. Its listed paths are prerendered at build.
import { ClientPost } from "./client-post";

export const revalidate = 1;

export function generateStaticParams() {
  return [{ slug: "prerendered-ok" }, { slug: "broken-prerendered" }];
}

export default async function Page({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  await new Promise((resolve) => setTimeout(resolve, 50));
  return <ClientPost slug={slug} />;
}
