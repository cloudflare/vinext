import type { ReactNode } from "react";

// A slot root layout whose only page is an intercepting page: Next.js still
// analyses it, as it walks up every layout from the intercepting page.
export const prefetch = "allow-runtime";

export default function ModalLayout({ children }: { children: ReactNode }) {
  return <div>{children}</div>;
}
