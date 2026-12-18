import Link from "next/link";
import "../shared.css";

// /a links shared.css through its server components only.
export default function APage() {
  return (
    <>
      <p id="a" className="shared-class">
        Hello A
      </p>
      <Link href="/page" id="to-page">
        To page
      </Link>
    </>
  );
}
