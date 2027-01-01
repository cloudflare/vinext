/**
 * Reproduces https://github.com/cloudflare/vinext/issues/834
 *
 * This is a SERVER component (no "use client" directive) that calls
 * usePathname() from next/navigation. It should throw a clear error
 * telling the developer to add "use client", but previously it
 * silently returned a fallback value.
 *
 * Like Next.js's navigation.react-server, the react-server `next/navigation`
 * has no client hooks, so a named `usePathname` import fails the production
 * build (MISSING_EXPORT). The namespace import keeps this fixture buildable.
 */
import * as navigation from "next/navigation";

export default function MissingUseClientPage() {
  // This should throw an error because we're in a server component
  const pathname = navigation.usePathname();

  return (
    <div>
      <h1>Missing use client test</h1>
      <p>Pathname: {pathname}</p>
    </div>
  );
}
