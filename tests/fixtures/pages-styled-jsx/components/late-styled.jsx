// Loaded lazily by pages/suspense.jsx, so its styled-jsx module first
// evaluates inside the render, and its rule registers after the shell.
export default function LateStyled() {
  return (
    <span>
      <style jsx>{`
        span {
          color: green;
        }
      `}</style>
      late styled-jsx
    </span>
  );
}
