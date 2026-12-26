// Dev overlay: console.error calls in the Pages Router. Next.js's Pages
// Router overlay shows a console.error whose second argument is an Error, and
// only logs anything else (pages-dev-overlay-setup.tsx).

// One call site for every Error it creates, so their stacks are equal.
function createSameSiteError(): Error {
  return new Error("pages-console-error: same call site");
}

// Logged by one button and thrown by another.
const keptError = new Error("pages-console-error: logged, dismissed, then thrown");

export default function DevOverlayConsoleErrorPage() {
  return (
    <div>
      <h1 data-testid="dev-overlay-console-error">Pages console.error</h1>
      <button
        data-testid="log-error"
        onClick={() => {
          console.error("Pages console error:", new Error("pages-console-error: logged Error"));
        }}
      >
        Log an Error
      </button>
      <button
        data-testid="log-string"
        onClick={() => {
          console.error("pages-console-error: logged string");
        }}
      >
        Log a string
      </button>
      <button
        data-testid="log-then-throw"
        onClick={() => {
          const error = new Error("pages-console-error: logged, then thrown");
          console.error("Pages console error:", error);
          setTimeout(() => {
            throw error;
          });
        }}
      >
        Log an Error, then throw it
      </button>
      <button
        data-testid="log-two"
        onClick={() => {
          console.error("Pages console error:", new Error("pages-console-error: first"));
          console.error("Pages console error:", new Error("pages-console-error: second"));
        }}
      >
        Log two Errors
      </button>
      <button
        data-testid="log-same-site"
        onClick={() => {
          for (let i = 0; i < 2; i++) {
            console.error("Pages console error:", createSameSiteError());
          }
        }}
      >
        Log two equal Errors from one call site
      </button>
      <button
        data-testid="log-kept"
        onClick={() => {
          console.error("Pages console error:", keptError);
        }}
      >
        Log the kept Error
      </button>
      <button
        data-testid="throw-kept"
        onClick={() => {
          setTimeout(() => {
            throw keptError;
          });
        }}
      >
        Throw the kept Error
      </button>
    </div>
  );
}
