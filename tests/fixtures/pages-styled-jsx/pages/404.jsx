// A status page renders through the error-page path, which collects its
// styled-jsx rules too.
export default function NotFound() {
  return (
    <main>
      <style jsx>{`
        h1 {
          color: crimson;
        }
      `}</style>
      <h1>styled-jsx not found</h1>
    </main>
  );
}
