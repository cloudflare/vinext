// @ts-expect-error cloudflare:workers is provided by the Worker runtime.
import { env } from "cloudflare:workers";

// Gives `lang` its values from a Worker binding, which only the Worker runtime
// has: the local Node build can't run it.
export async function generateStaticParams() {
  return JSON.parse(await env.LANGS.get("langs"));
}

export default function Root({ children }: { children: React.ReactNode }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
