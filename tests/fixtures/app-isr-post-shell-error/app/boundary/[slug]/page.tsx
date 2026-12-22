import { notFound } from "next/navigation";

// An ISR page that calls notFound() in its shell, so its 404 document is the
// segment's not-found.tsx, rendered on its own. Its listed path is prerendered
// at build.
export const revalidate = 1;

export function generateStaticParams() {
  return [{ slug: "prerendered" }];
}

export default function Page() {
  notFound();
}
