"use client";

// Ported from Next.js: test/e2e/import-meta-env/app/client-env.tsx
// https://github.com/vercel/next.js/blob/canary/test/e2e/import-meta-env/app/client-env.tsx
import { useEffect, useState } from "react";

const env = import.meta.env;
const { DEV, PROD, MODE, BASE_URL, SSR } = env;
const bracketMode = import.meta.env["MODE"];
const unknown = (env as unknown as Record<string, unknown>).UNKNOWN;

export function ClientEnv() {
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  if (!mounted) {
    return <div id="client-env-pending" />;
  }

  return (
    <dl id="client-env">
      <dt>env</dt>
      <dd>{JSON.stringify({ DEV, PROD, MODE, BASE_URL, SSR })}</dd>
      <dt>bracket-mode</dt>
      <dd>{bracketMode}</dd>
      <dt>unknown</dt>
      <dd>{String(unknown)}</dd>
    </dl>
  );
}
