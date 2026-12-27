import { headers } from "next/headers";

// Next.js renders a slot's not-found file with the page, shown or not, so a
// headers() read here would fail every render of this `dynamic = "error"`
// route. It reads them only once the test marks the team missing, so the
// first render is stored and the regeneration is the one that fails.
export default async function TeamNotFound() {
  if (Reflect.get(globalThis, "__SEARCH_PARAMS_GATE_TEAM_MISSING__") !== true) {
    return <span data-testid="team-not-found" />;
  }
  const requestHeaders = await headers();
  return <span data-testid="team-not-found">{requestHeaders.get("user-agent")}</span>;
}
