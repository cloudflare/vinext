import Link from "next/link";

// No document title and no h1: the announcer falls back to window.location.pathname.
export const metadata = { title: "" };

export default function RouteAnnouncerNoHeadingPage() {
  return (
    <main>
      <p>Route Announcer No Heading</p>
      <Link
        href="/route-announcer/untitled/empty-heading?from=link#empty-heading"
        id="to-empty-heading"
      >
        Go to the page with an empty heading
      </Link>
      <Link href="/route-announcer" id="to-start">
        Back to start
      </Link>
    </main>
  );
}
