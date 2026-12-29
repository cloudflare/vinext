export default function Layout({
  children,
  aside,
}: {
  children: React.ReactNode;
  aside: React.ReactNode;
}) {
  return (
    <div>
      {children}
      {aside}
    </div>
  );
}
