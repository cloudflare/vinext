import { Segments } from "../../parallel-slot-segments/segments";

export default function TeamLayout({ children }: { children: React.ReactNode }) {
  return (
    <div>
      <Segments name="team-layout" parallelRouteKey="children" />
      {children}
    </div>
  );
}
