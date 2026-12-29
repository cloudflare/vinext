import Link from "next/link";

export default function ReplaceStateBackSearchParamsB() {
  return (
    <>
      <h1 id="page-b">b</h1>
      <Link href="/replace-state-back-search-params/slow" prefetch={false} id="go-to-slow">
        Go to slow
      </Link>
    </>
  );
}
