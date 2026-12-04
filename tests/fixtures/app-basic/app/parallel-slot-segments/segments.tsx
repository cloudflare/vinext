"use client";

import { useSelectedLayoutSegment, useSelectedLayoutSegments } from "next/navigation";

export function Segments({ name, parallelRouteKey }: { name: string; parallelRouteKey: string }) {
  const segments = useSelectedLayoutSegments(parallelRouteKey);
  const segment = useSelectedLayoutSegment(parallelRouteKey);
  return (
    <div id={`${name}-${parallelRouteKey}`}>
      {JSON.stringify(segments)} {JSON.stringify(segment)}
    </div>
  );
}
