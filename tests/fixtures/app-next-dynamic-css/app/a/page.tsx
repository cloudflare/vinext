import Link from "next/link";
import "../shared.css";

// /a links shared.css through its server components only.
export default function APage() {
  return (
    <>
      <p id="a" className="shared-class">
        Hello A
      </p>
      <Link href="/d" id="to-d">
        To D
      </Link>
      <Link href="/page" id="to-page">
        To page
      </Link>
      <Link href="/f" id="to-f">
        To F
      </Link>
      <Link href="/g/nested" id="to-g">
        To G
      </Link>
      <Link href="/h/nested" id="to-h">
        To H
      </Link>
      <Link href="/i" id="to-i" prefetch={false}>
        To I
      </Link>
      <Link href="/j" id="to-j">
        To J
      </Link>
    </>
  );
}
