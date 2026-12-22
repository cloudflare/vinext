"use client";

import { useTransition } from "react";
import { permanentRedirectAction, redirectAction } from "../actions/actions";

export default function RedirectForm() {
  const [isPending, startTransition] = useTransition();

  return (
    <div>
      <button
        type="button"
        data-testid="redirect-btn"
        disabled={isPending}
        onClick={() => {
          startTransition(() => {
            void redirectAction();
          });
        }}
      >
        {isPending ? "Redirecting..." : "Redirect to About"}
      </button>
      <button
        type="button"
        data-testid="permanent-redirect-btn"
        disabled={isPending}
        onClick={() => startTransition(() => void permanentRedirectAction())}
      >
        Permanently redirect to About
      </button>
      <button
        type="button"
        data-testid="permanent-redirect-replace-btn"
        disabled={isPending}
        onClick={() => startTransition(() => void permanentRedirectAction("replace"))}
      >
        Permanently redirect and replace history
      </button>
    </div>
  );
}
