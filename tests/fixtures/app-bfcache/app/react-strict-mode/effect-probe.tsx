"use client";

import { useEffect, useState } from "react";

declare global {
  interface Window {
    __STRICT_MODE_EFFECT_SETUPS__?: number;
  }
}

// Used by E2E: app-router-bfcache/react-strict-mode-disabled.spec.ts. Under <React.StrictMode>
// in development, React runs the effect's setup twice when this component
// mounts on the client (for example after a client navigation).
export function EffectProbe() {
  const [hydrated, setHydrated] = useState(false);

  useEffect(() => {
    window.__STRICT_MODE_EFFECT_SETUPS__ = (window.__STRICT_MODE_EFFECT_SETUPS__ ?? 0) + 1;
    setHydrated(true);
  }, []);

  return <p data-testid="strict-mode-probe">{hydrated ? "hydrated" : "pending"}</p>;
}
