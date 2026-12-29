import Link from "next/link";

export const metadata = { title: "slot intercept feed title" };

export default function Page() {
  return (
    <>
      <p id="slot-intercept-feed">feed page</p>
      <Link id="slot-intercept-link" href="/slot-intercept/photo" prefetch={false}>
        open photo
      </Link>
    </>
  );
}
