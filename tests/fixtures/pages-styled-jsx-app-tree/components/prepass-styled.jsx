import { useStyleRegistry } from "styled-jsx";

// Rendered only by `_app.getInitialProps`'s `AppTree` pass.
export default function PrepassStyled() {
  // Next.js's request registry, so `add` never sees `null`.
  useStyleRegistry().add({ id: "prepass-hook", children: "i.jsx-prepass-hook{color:tan}" });
  return (
    <span>
      <style jsx>{`
        span {
          color: goldenrod;
        }
      `}</style>
      prepass
    </span>
  );
}
