"use client";

// Next.js reads the local name of a specifier: `runtime` is rejected.
const runtime = "edge";

export { runtime as value };

export default function Page() {
  return <h1>client-config-as-other</h1>;
}
