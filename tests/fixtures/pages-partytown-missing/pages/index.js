import Script from "next/script";

export default function Page() {
  return (
    <>
      <Script src="https://example.vercel.sh/script.js" strategy="worker" />
      <p>Partytown</p>
    </>
  );
}
