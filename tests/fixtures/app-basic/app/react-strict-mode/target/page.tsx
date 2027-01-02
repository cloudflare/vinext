import { EffectProbe } from "../effect-probe";

// Used by E2E: app-router/react-strict-mode.spec.ts.
export default function ReactStrictModeTargetPage() {
  return (
    <main>
      <h1>React Strict Mode target</h1>
      <EffectProbe />
    </main>
  );
}
