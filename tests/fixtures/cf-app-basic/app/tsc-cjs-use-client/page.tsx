// A "use client" component that tsc compiled to CommonJS ("use strict" first,
// `exports.X = X`, next/script through __importDefault), nested in a package
// whose entry re-exports it, like @next/third-parties/google.
import { TscCjsClient } from "tsc-cjs-use-client";

export default function Page() {
  return <TscCjsClient label="ok" />;
}
