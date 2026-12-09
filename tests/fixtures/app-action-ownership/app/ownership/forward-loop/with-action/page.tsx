import { ErrorBoundary } from "./error-boundary";

// Ported from Next.js: test/e2e/app-dir/action-forward-loop
// Middleware rewrites this page's action POSTs to /without-action, which does
// not own the action, and rewrites the forwarded request the same way.
export default function Page() {
  return (
    <main>
      <h1 id="with-action-page">with-action</h1>
      <ErrorBoundary>
        <form
          action={async () => {
            "use server";
          }}
        >
          <button id="run-action">Run action</button>
        </form>
      </ErrorBoundary>
    </main>
  );
}
