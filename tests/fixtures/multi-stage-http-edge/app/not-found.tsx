import { headers } from "next/headers";

// Next.js rejects a dynamicParams = false miss while routing, so a request
// another route answers never renders this. It fails on request, so a render
// of it shows up as a failed response.
export default async function NotFound() {
  if ((await headers()).get("x-test-not-found-throws") === "1") {
    throw new Error("not-found rendered for a request another route answers");
  }
  return <p data-testid="not-found">multi-stage-http-edge:not-found</p>;
}
