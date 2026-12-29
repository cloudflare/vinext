export default function RackAsideLayout({
  children,
  extra,
}: {
  children: React.ReactNode;
  extra: React.ReactNode;
}) {
  return (
    <aside>
      {children}
      {extra}
    </aside>
  );
}
