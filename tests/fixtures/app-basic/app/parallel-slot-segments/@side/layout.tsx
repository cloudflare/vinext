import { Segments } from "../segments";

export default function SideLayout({ children }: { children: React.ReactNode }) {
  return (
    <aside>
      <Segments name="side-layout" parallelRouteKey="children" />
      {children}
    </aside>
  );
}
