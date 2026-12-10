import Link from "next/link";
import { EffectProbe } from "../effect-probe";

const base = "/bfcache-effects/owned-panels";

// The panel slot has no error.tsx of its own, so this segment's error.tsx
// catches the slot's errors.
export default function OwnedPanelsLayout({
  children,
  panel,
}: {
  children: React.ReactNode;
  panel: React.ReactNode;
}) {
  return (
    <section>
      <EffectProbe name="owned-panels-layout" />
      {["a", "b"].map((id) => (
        <Link key={id} href={`${base}/${id}`}>
          Owned panel {id}
        </Link>
      ))}
      <div>{children}</div>
      <aside>{panel}</aside>
    </section>
  );
}
