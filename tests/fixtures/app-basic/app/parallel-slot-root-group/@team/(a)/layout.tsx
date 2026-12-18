import { Segments } from "../../../parallel-slot-segments/segments";

export default function GroupLayout({ children }: { children: React.ReactNode }) {
  return (
    <div>
      <Segments name="group-layout" parallelRouteKey="children" />
      {children}
    </div>
  );
}
