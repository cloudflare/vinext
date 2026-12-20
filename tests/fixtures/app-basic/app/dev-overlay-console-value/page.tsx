import { ConsoleErrorRenderThrower } from "./console-error-render-thrower";
import { ConsoleValueThrower } from "./console-value-thrower";
import { DidCatchLogger } from "./did-catch-logger";
import { ThrownLoggedRethrown } from "./thrown-logged-rethrown";

export default function Page() {
  return (
    <>
      <ConsoleValueThrower />
      <ConsoleErrorRenderThrower />
      <ThrownLoggedRethrown />
      <DidCatchLogger />
    </>
  );
}
