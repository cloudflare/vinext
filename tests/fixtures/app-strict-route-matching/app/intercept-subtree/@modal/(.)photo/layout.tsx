import type { ReactNode } from "react";

export default function InterceptedPhotoLayout({
  catchall,
  specific,
}: {
  catchall: ReactNode;
  specific: ReactNode;
}) {
  return (
    <div id="intercept-subtree-modal">
      {catchall}
      {specific}
    </div>
  );
}
