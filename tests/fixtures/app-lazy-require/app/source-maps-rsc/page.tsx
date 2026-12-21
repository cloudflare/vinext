// Ported from Next.js:
// test/e2e/app-dir/non-root-project-monorepo/apps/web/app/source-maps-rsc/page.tsx
export default async function Page() {
  // We don't want the build to fail in production
  if (process.env.NODE_ENV === "development") {
    innerFunction();
  }
  return <p id="rsc">Hello Source Maps</p>;
}

function innerFunction() {
  innerArrowFunction();
}

const innerArrowFunction = () => {
  require("../separate-file");
};
