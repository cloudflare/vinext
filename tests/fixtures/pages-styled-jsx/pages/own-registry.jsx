import { StyleRegistry } from "styled-jsx";

// Styles rendered inside StyleRegistry components of the app's own. In Next.js
// the render's registry is outermost, so these registries reuse it and their
// rules reach the document head.
function Title() {
  return (
    <h1>
      <style jsx>{`
        h1 {
          color: teal;
        }
      `}</style>
      own registry
    </h1>
  );
}

function Note() {
  return (
    <p>
      <style jsx>{`
        p {
          color: orange;
        }
      `}</style>
      sibling registry
    </p>
  );
}

export default function Page() {
  return (
    <div>
      <StyleRegistry>
        <Title />
      </StyleRegistry>
      <StyleRegistry>
        <Note />
      </StyleRegistry>
    </div>
  );
}
