// Dev overlay: console.error calls in the Pages Router. Next.js's Pages
// Router overlay shows a console.error whose second argument is an Error, and
// only logs anything else (pages-dev-overlay-setup.tsx).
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
    </div>
  );
}
