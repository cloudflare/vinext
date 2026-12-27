// A TypeScript import-equals export, which Next.js doesn't read as segment
// config: `next build --webpack` accepts it under cacheComponents.
export import runtime = require("./runtime-value");

export default function Page() {
  return <h1>ts-import-equals {runtime}</h1>;
}
