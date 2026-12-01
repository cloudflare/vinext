// Next.js analyzes every layout.<extension> above a page, not only the first.
export const runtime = "edge";

export function generateStaticParams() {
  return [{}];
}

export default function DocsLayout({ children }) {
  return children;
}
