import { redirectExternally, redirectToRouteHandler } from "../actions";

// next.config.ts adds a config Set-Cookie to this path. The redirects these
// actions answer carry no Flight body, and must send that cookie once.
export default function ActionCacheControlConfigCookiePage() {
  return (
    <main>
      <p id="action-cache-control-config-cookie">config cookie</p>
      <form action={redirectExternally}>
        <button>Redirect externally</button>
      </form>
      <form action={redirectToRouteHandler}>
        <button>Redirect to a route handler</button>
      </form>
    </main>
  );
}
