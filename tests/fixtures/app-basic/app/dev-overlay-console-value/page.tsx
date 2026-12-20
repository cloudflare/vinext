import { ConsoleErrorRenderThrower } from "./console-error-render-thrower";
import { ConsoleValueThrower } from "./console-value-thrower";
import { ThrownLoggedRethrown } from "./thrown-logged-rethrown";

export default function Page() {
  return (
    <>
      <ConsoleValueThrower />
      <ConsoleErrorRenderThrower />
      <ThrownLoggedRethrown />
    </>
  );
}
