// Ported from Next.js: test/e2e/streaming-ssr/streaming-ssr/pages/index.js
// https://github.com/vercel/next.js/blob/canary/test/e2e/streaming-ssr/streaming-ssr/pages/index.js
export default function Page() {
  return (
    <div>
      <style jsx>{`
        p {
          color: blue;
        }
      `}</style>
      <p>styled-jsx streaming</p>
    </div>
  );
}

export const config = { runtime: "experimental-edge" };
