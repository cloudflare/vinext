export default function Layout({
  children,
  slot,
}: {
  children: React.ReactNode;
  slot: React.ReactNode;
}) {
  return (
    <div>
      <section id="children">{children}</section>
      <section id="slot">{slot}</section>
    </div>
  );
}
