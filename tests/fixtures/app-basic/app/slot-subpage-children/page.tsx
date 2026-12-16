import Link from "next/link";

export default function SlotSubpageChildrenPage() {
  return (
    <div>
      <p data-testid="slot-subpage-page">Own page</p>
      <Link href="/slot-subpage-children/drawer" data-testid="slot-subpage-drawer-link">
        Open drawer
      </Link>
    </div>
  );
}
