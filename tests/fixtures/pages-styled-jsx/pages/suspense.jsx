import { Suspense, lazy } from "react";

// Resolves after the shell, so its styled-jsx module loads during the render.
const LateStyled = lazy(() =>
  new Promise((resolve) => setTimeout(resolve, 50)).then(
    () => import("../components/late-styled.jsx"),
  ),
);

export default function SuspensePage() {
  return (
    <main>
      <style jsx>{`
        p {
          color: slateblue;
        }
      `}</style>
      <p>shell</p>
      <Suspense fallback={<p>loading late styles</p>}>
        <LateStyled />
      </Suspense>
    </main>
  );
}
