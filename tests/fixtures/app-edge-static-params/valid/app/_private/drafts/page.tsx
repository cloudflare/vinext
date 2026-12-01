// A private folder is no route: Next.js builds it.
export const runtime = "edge";

export function generateStaticParams() {
  return [{}];
}

export default function Draft() {
  return null;
}
