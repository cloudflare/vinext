import { EffectProbe } from "../effect-probe";

// Used by E2E: app-router-bfcache/react-strict-mode-disabled.spec.ts.
export default function ReactStrictModeTargetPage() {
  return (
    <main>
      <h1>React Strict Mode target</h1>
      <EffectProbe />
    </main>
  );
}
