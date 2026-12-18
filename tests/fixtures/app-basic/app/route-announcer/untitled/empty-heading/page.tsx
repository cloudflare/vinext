import Link from "next/link";

// No document title and an empty h1: the announcer falls back to window.location.pathname.
export const metadata = { title: "" };

export default function RouteAnnouncerEmptyHeadingPage() {
  return (
    <main>
      <h1 id="empty-heading" />
      <p>Route Announcer Empty Heading</p>
      <Link href="/route-announcer/untitled/no-heading" id="to-no-heading">
        Go to the page with no heading
      </Link>
    </main>
  );
}
