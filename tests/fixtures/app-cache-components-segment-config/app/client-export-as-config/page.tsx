"use client";

// Next.js reads the local name of a specifier: `value` is not a segment config.
const value = "edge";

export { value as runtime };

export default function Page() {
  return <h1>client-export-as-config</h1>;
}
