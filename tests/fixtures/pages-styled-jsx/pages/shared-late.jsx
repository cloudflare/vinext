import { Suspense, lazy } from "react";
import SharedStyled from "../components/shared-styled.jsx";

// Resolves after the shell, and renders the shell's styled-jsx style again.
const LateShared = lazy(() =>
  new Promise((resolve) => setTimeout(resolve, 50)).then(
    () => import("../components/late-shared.jsx"),
  ),
);

export default function SharedLatePage() {
  return (
    <main>
      <SharedStyled>shell shared</SharedStyled>
      <Suspense fallback={<p>loading shared</p>}>
        <LateShared />
      </Suspense>
    </main>
  );
}
