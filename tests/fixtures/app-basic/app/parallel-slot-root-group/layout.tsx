import { Segments } from "../parallel-slot-segments/segments";

// A slot whose root page sits in a route group: @team/(a)/page.tsx.
export default function Layout({
  children,
  team,
}: {
  children: React.ReactNode;
  team: React.ReactNode;
}) {
  return (
    <section>
      <Segments name="root-group" parallelRouteKey="team" />
      {children}
      {team}
    </section>
  );
}
