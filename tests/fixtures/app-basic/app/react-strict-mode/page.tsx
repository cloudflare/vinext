import Link from "next/link";
import { EffectProbe } from "./effect-probe";

// Used by E2E: app-router/react-strict-mode.spec.ts.
export default function ReactStrictModePage() {
  return (
    <main>
      <h1>React Strict Mode</h1>
      <EffectProbe />
      <Link href="/react-strict-mode/target" prefetch={false} data-testid="strict-mode-link">
        Target
      </Link>
    </main>
  );
}
