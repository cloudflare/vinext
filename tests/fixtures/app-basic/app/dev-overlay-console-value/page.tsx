import { ConsoleErrorRenderThrower } from "./console-error-render-thrower";
import { ConsoleValueThrower } from "./console-value-thrower";

export default function Page() {
  return (
    <>
      <ConsoleValueThrower />
      <ConsoleErrorRenderThrower />
    </>
  );
}
