import { cacheLife } from "next/cache";

async function getValue() {
  "use cache";
  cacheLife("hours");
  return "cached value";
}

export default async function CachedPage() {
  return <h1 id="cached">{await getValue()}</h1>;
}
