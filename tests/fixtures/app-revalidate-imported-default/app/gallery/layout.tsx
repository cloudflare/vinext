export default function GalleryLayout({
  children,
  side,
}: {
  children: React.ReactNode;
  side: React.ReactNode;
}) {
  return (
    <section>
      {children}
      {side}
    </section>
  );
}
