// The error page of a page that throws while rendering (dev renders
// `_error` for it; production would prefer a `/500`).
export default function ErrorPage() {
  return (
    <main>
      <style jsx>{`
        h1 {
          color: firebrick;
        }
      `}</style>
      <h1>styled-jsx server error</h1>
    </main>
  );
}
