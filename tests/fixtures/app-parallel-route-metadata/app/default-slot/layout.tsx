export const dynamic = "force-dynamic";

export default function Layout({ children, slot }) {
  return (
    <>
      <div id="default-slot-children">{children}</div>
      <div id="default-slot-slot">{slot}</div>
    </>
  );
}
