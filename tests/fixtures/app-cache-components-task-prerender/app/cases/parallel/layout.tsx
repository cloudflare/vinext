import { Suspense } from "react";
import { getSentinelValue } from "../../getSentinelValue";

export default function Layout({
  children,
  slot,
}: {
  children: React.ReactNode;
  slot: React.ReactNode;
}) {
  return (
    <>
      <div id="layout">{getSentinelValue()}</div>
      <Suspense fallback={<div id="slot-fallback">loading slot</div>}>{slot}</Suspense>
      {children}
    </>
  );
}
