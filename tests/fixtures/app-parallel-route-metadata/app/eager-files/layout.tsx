import type { ReactNode } from "react";
import { waitForImageMetadata } from "./state";

// Waits for its own folder's generateImageMetadata(), which Next.js starts
// before the segment's generators (resolveStaticMetadata).
export async function generateMetadata() {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const started = await Promise.race([
    waitForImageMetadata().then(() => true),
    new Promise<boolean>((resolve) => {
      timeout = setTimeout(() => resolve(false), 3000);
    }),
  ]);
  clearTimeout(timeout);
  return {
    title: started ? "image metadata started eagerly" : "image metadata waited for the layout",
  };
}

export default function Layout({ children, slot }: { children: ReactNode; slot: ReactNode }) {
  return (
    <>
      {children}
      {slot}
    </>
  );
}
