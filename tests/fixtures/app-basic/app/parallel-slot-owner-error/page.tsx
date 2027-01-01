import Link from "next/link";

export default function ParallelSlotOwnerErrorPage() {
  return (
    <div>
      <p data-testid="owner-error-page">Owner page</p>
      <Link href="/parallel-slot-owner-error/broken" data-testid="owner-error-broken-link">
        Broken panel
      </Link>
    </div>
  );
}
