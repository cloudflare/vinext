import { Suspense, lazy } from "react";

// Resolves after the shell, so the body streams the boundary's content later.
const LateStyled = lazy(() =>
  new Promise((resolve) => setTimeout(resolve, 50)).then(
    () => import("../components/late-styled.jsx"),
  ),
);

export default function SuspensePage() {
  return (
    <main>
      <p>shell</p>
      <Suspense fallback={<p>loading late styles</p>}>
        <LateStyled />
      </Suspense>
    </main>
  );
}
