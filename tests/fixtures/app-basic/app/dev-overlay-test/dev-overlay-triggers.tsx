"use client";

import { useRef, useState } from "react";

// One Error object, logged on every click.
const loggedAgainError = new Error("logged again after dismissal");

export function DevOverlayTriggers() {
  const [renderThrow, setRenderThrow] = useState(false);
  const resizeLoopTarget = useRef<HTMLDivElement>(null);

  if (renderThrow) {
    // Reproduces the "DropZone is not defined" style failure: a runtime
    // ReferenceError thrown during render with no error boundary above.
    throw new ReferenceError("DropZone is not defined");
  }

  return (
    <div>
      <button data-testid="trigger-render-error" onClick={() => setRenderThrow(true)}>
        Trigger render error
      </button>
      <button
        data-testid="trigger-window-error"
        onClick={() => {
          // Asynchronously thrown so it bypasses React and lands on
          // window.onerror, like a misbehaving third-party script would.
          setTimeout(() => {
            throw new Error("uncaught timer error");
          }, 0);
        }}
      >
        Trigger window error
      </button>
      <button
        data-testid="trigger-unhandled-rejection"
        onClick={() => {
          // No .catch() — must reach window.onunhandledrejection.
          void Promise.reject(new Error("unhandled rejection from button"));
        }}
      >
        Trigger unhandled rejection
      </button>
      <button
        data-testid="trigger-console-error"
        onClick={() => {
          // React-free console.error with a %s placeholder, as in Next.js's
          // capture-console-error-owner-stack test.
          console.error("trigger an console <%s>", "error");
        }}
      >
        Trigger console error
      </button>
      <button
        data-testid="trigger-console-error-then-throw"
        onClick={() => {
          // The same Error logged, then thrown: one overlay entry, as in
          // Next.js, where the later report of the logged object is dropped.
          const error = new Error("logged then thrown");
          console.error(error);
          setTimeout(() => {
            throw error;
          }, 0);
        }}
      >
        Trigger console error then throw
      </button>
      <button
        data-testid="trigger-console-error-non-string-stack"
        onClick={() => {
          // An Error's stack is writable; logging one whose stack isn't a
          // string still reaches the console and the overlay.
          const error = new Error("logged with a non-string stack");
          (error as { stack: unknown }).stack = 42;
          console.error(error);
        }}
      >
        Trigger a console error whose stack is not a string
      </button>
      <button
        data-testid="trigger-console-error-then-throw-twin-sync"
        onClick={() => {
          // Two equal Errors from one call site: the first logged, then the
          // second thrown in the same task, which React reports to the window
          // at once. The earlier Console Error is the one entry, as in
          // Next.js, where every report is queued in order.
          const [logged, thrown] = [1, 2].map(() => new Error("logged, then an equal one thrown"));
          console.error(logged);
          throw thrown;
        }}
      >
        Trigger a console error, then throw an equal Error in the same task
      </button>
      <button
        data-testid="trigger-console-error-twins-then-throw"
        onClick={() => {
          // Two Errors from one call site share a dedupe key, so they are one
          // Console Error; throwing the second one adds no second entry.
          const errors = [1, 2].map(() => new Error("one call site"));
          for (const error of errors) console.error(error);
          setTimeout(() => {
            throw errors[1];
          }, 0);
        }}
      >
        Trigger two console errors from one call site, then throw the second
      </button>
      <button
        data-testid="trigger-console-error-then-throw-twin"
        onClick={() => {
          // Two equal Errors from one call site: only the first is logged,
          // and throwing the second is the same issue as its Console Error.
          // Both outside React, so neither has an owner stack.
          setTimeout(() => {
            const [logged, thrown] = [1, 2].map(() => new Error("only the first one logged"));
            console.error(logged);
            setTimeout(() => {
              throw thrown;
            }, 0);
          }, 0);
        }}
      >
        Trigger a console error, then throw an equal Error
      </button>
      <button
        data-testid="trigger-throw-then-console-error-twin-then-throw"
        onClick={() => {
          // An Error thrown first, then an equal one logged and thrown: the
          // logged one matches the thrown one's entry and stays that entry.
          setTimeout(() => {
            const [first, second] = [1, 2].map(() => new Error("thrown, then an equal one logged"));
            setTimeout(() => {
              throw first;
            }, 0);
            setTimeout(() => {
              console.error(second);
              setTimeout(() => {
                throw second;
              }, 0);
            }, 50);
          }, 0);
        }}
      >
        Throw an Error, then log and throw an equal one
      </button>
      <button
        data-testid="trigger-console-error-like-then-reject"
        onClick={() => {
          // An error-like value that isn't an Error instance (as from another
          // realm): logged, then rejected, it stays one Console Error. Logged
          // outside React, it has no owner stack, and no stack of its own.
          setTimeout(() => {
            const errorLike = { name: "Error", message: "error-like logged then rejected" };
            console.error(errorLike);
            setTimeout(() => {
              void Promise.reject(errorLike);
            }, 0);
          }, 0);
        }}
      >
        Trigger console error with an error-like value, then reject it
      </button>
      <button
        data-testid="trigger-console-error-same-object"
        onClick={() => {
          console.error(loggedAgainError);
        }}
      >
        Trigger console error with the same Error
      </button>
      <button
        data-testid="trigger-resize-observer-loop"
        onClick={() => {
          const target = resizeLoopTarget.current;
          if (!target) return;
          // Resizing the observed element inside its own callback makes
          // Chromium fire a window "error" event with `error === null` and the
          // message "ResizeObserver loop completed with undelivered
          // notifications." No script failed, so the overlay must stay closed.
          let resizes = 0;
          const observer = new ResizeObserver(() => {
            resizes++;
            target.style.width = `${20 + resizes * 10}px`;
            if (resizes > 2) observer.disconnect();
          });
          observer.observe(target);
        }}
      >
        Trigger ResizeObserver loop
      </button>
      <div ref={resizeLoopTarget} style={{ width: 10, height: 10 }} />
    </div>
  );
}
