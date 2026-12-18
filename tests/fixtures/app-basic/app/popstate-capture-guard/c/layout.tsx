import { ClientOnly } from "./client-only";

// A stored page whose client page renders only in the browser, so its
// document hides the query and the browser hydrates with its own.
export const revalidate = 60;

export default function PopstateCaptureGuardCLayout({ children }: { children: React.ReactNode }) {
  return (
    <main>
      <h1>Page C</h1>
      <ClientOnly>{children}</ClientOnly>
    </main>
  );
}
