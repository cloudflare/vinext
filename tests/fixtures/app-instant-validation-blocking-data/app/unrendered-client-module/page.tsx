// A page that imports a client module it doesn't render, beside a Client
// Component reading uncached data outside <Suspense>.
import { ClientData } from "./data";
import { NeverLoaded } from "./never";

const components: Record<string, (() => React.ReactNode) | undefined> = { never: NeverLoaded };

export default function Page() {
  // A key the bundler can't fold, which names no component.
  const Unrendered = components[["un", "rendered"].join("")];
  return (
    <main>
      {Unrendered ? <Unrendered /> : null}
      <ClientData />
    </main>
  );
}
