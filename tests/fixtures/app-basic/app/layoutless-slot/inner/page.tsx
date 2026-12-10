import Link from "next/link";

export default function Page() {
  return (
    <div>
      <p>inner-page</p>
      <Link href="/layoutless-slot/inner/more">More</Link>
    </div>
  );
}
