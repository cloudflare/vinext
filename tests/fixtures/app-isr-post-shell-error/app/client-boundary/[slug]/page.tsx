import { notFound } from "next/navigation";

// An ISR page that calls notFound() in its shell, so its 404 document is the
// segment's not-found.tsx, whose client component throws during SSR.
export const revalidate = 1;

export function generateStaticParams() {
  return [];
}

export default function Page() {
  notFound();
}
