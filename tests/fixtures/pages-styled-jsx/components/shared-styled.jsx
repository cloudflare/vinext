// Rendered both in the shell and in a boundary that resolves later
// (pages/shared-late.jsx), with the same static style ID.
export default function SharedStyled({ children }) {
  return (
    <b>
      <style jsx>{`
        b {
          color: indigo;
        }
      `}</style>
      {children}
    </b>
  );
}
