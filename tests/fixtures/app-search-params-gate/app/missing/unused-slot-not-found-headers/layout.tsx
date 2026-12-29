// A revalidated `dynamic = "error"` route whose team slot renders, beside a
// not-found file that reads the request headers and is never shown.
export default function Layout({
  children,
  team,
}: {
  children: React.ReactNode;
  team: React.ReactNode;
}) {
  return (
    <div>
      <main>{children}</main>
      <section>{team}</section>
    </div>
  );
}
