import Link from "next/link";

export const metadata = { title: "sibling intercept feed title" };

export default function Page() {
  return (
    <>
      <p id="sibling-intercept-feed">feed page</p>
      <Link id="sibling-intercept-link" href="/sibling-intercept/photo" prefetch={false}>
        open photo
      </Link>
    </>
  );
}
