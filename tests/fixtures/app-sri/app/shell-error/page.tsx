import { ServerThrower } from "./server-thrower";

export const dynamic = "force-dynamic";

// The client component throws outside any boundary while rendering on the
// server, so the HTML shell fails and the server sends the error document.
export default function ShellError() {
  return <ServerThrower />;
}
