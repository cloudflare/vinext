// The @alpha slot has a page only at /unmatched-slot-metadata. On
// /unmatched-slot-metadata/settings it is unmatched and renders default.tsx,
// so Next.js leaves @alpha/layout.tsx out of the loader tree (and its metadata).
export default function UnmatchedSlotMetadataLayout({
  children,
  alpha,
}: {
  children: React.ReactNode;
  alpha: React.ReactNode;
}) {
  return (
    <div data-testid="unmatched-slot-metadata-layout">
      {children}
      {alpha}
    </div>
  );
}
