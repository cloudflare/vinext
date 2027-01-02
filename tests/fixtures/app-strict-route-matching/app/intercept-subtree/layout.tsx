import type { ReactNode } from "react";

/**
 * @modal intercepts photo/[...slug] with a subtree of its own slots, @catchall
 * and @specific, neither with a default. Each of their pages is an
 * interception matcher missing the other slot, so strict matching omits both,
 * and a client navigation renders the photo page in dev. Both pages are then
 * in no complete route, so `next build` fails. @modal/(.)kept/[id] has no
 * slots below it and stays.
 */
export default function InterceptSubtreeLayout({
  children,
  modal,
}: {
  children: ReactNode;
  modal: ReactNode;
}) {
  return (
    <div id="intercept-subtree-layout">
      {children}
      {modal}
    </div>
  );
}
