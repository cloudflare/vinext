// "allow-runtime" was an earlier canary value that Next.js no longer accepts.
export const prefetch = "allow-runtime";

export default function Page() {
  return <p>Invalid prefetch value</p>;
}
