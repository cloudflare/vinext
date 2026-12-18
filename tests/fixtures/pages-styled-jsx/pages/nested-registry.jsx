import { StyleRegistry } from "styled-jsx";

// A registry of the app's own (as some providers add) shares the framework's
// root registry, so these styles still render during SSR.
export default function Page() {
  return (
    <StyleRegistry>
      <div>
        <style jsx>{`
          h2 {
            color: orange;
          }
        `}</style>
        <h2>nested registry</h2>
      </div>
    </StyleRegistry>
  );
}
