export const instant = true;

export default async function Layout({ children }: { children: React.ReactNode }) {
  return (
    <div>
      <p>
        This is a layout with <code>instant = true</code>.
      </p>
      <hr />
      {children}
    </div>
  );
}
