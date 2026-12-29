export default function Layout({
  children,
  side,
}: {
  children: React.ReactNode;
  side: React.ReactNode;
}): React.ReactNode {
  return (
    <>
      {children}
      {side}
    </>
  );
}
