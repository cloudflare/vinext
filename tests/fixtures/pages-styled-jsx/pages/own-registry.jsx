import { StyleRegistry, createStyleRegistry } from "styled-jsx";

// A registry the app configures and shares across requests, holding a rule of
// its own. In Next.js the render's registry is outermost, and styled-jsx's
// StyleRegistry takes the registry in context before its `registry` prop, so
// the page's rules go to the render's registry and this one is left alone.
const sharedRegistry = createStyleRegistry();
sharedRegistry.add({ id: "shared-only", children: ["p.shared-only{color:red}"] });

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
      <StyleRegistry registry={sharedRegistry}>
        <Title />
      </StyleRegistry>
      <StyleRegistry>
        <Note />
      </StyleRegistry>
    </div>
  );
}
