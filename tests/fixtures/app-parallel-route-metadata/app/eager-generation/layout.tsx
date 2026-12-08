import type { ReactNode } from "react";
import { waitForGenerator } from "./state";

// Resolves only once both branches' page generators have started, so the
// description and color scheme show whether they ran before this resolved.
async function startedEagerly(names: string[]): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const result = await Promise.race([
    Promise.all(names.map(waitForGenerator)).then(() => true),
    new Promise<boolean>((resolve) => {
      timeout = setTimeout(() => resolve(false), 5000);
    }),
  ]);
  clearTimeout(timeout);
  return result;
}

export async function generateMetadata() {
  return {
    description: (await startedEagerly(["children", "slot"]))
      ? "parallel generators started eagerly"
      : "parallel generators were serialized",
  };
}

export async function generateViewport() {
  return {
    colorScheme: (await startedEagerly(["children-viewport", "slot-viewport"]))
      ? ("dark" as const)
      : ("light" as const),
  };
}

export default function Layout({ children, slot }: { children: ReactNode; slot: ReactNode }) {
  return (
    <main>
      {children}
      {slot}
    </main>
  );
}
