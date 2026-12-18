import Link from "next/link";

export default function PopstateCaptureGuardHome() {
  return (
    <main>
      <h1>Home</h1>
      <Link href="/popstate-capture-guard/b">Go to B</Link>
      <Link href="/popstate-capture-guard/c?q=c">C with a query</Link>
    </main>
  );
}
