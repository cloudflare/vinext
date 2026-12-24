/**
 * A promise that follows `promise` and calls `onUse` the first time something
 * reads it: `await`, `then`, `catch` or `finally` (the last two go through
 * `then`). `await` calls a Promise subclass's own `then`, which a patched
 * method on a native promise doesn't get. Like Next.js's `trackPromiseUsed`
 * (`packages/next/src/server/dynamic-rendering-utils.ts`), derived promises
 * are plain promises: only the first level is tracked.
 */
class UseTrackedPromise<T> extends Promise<T> {
  static override get [Symbol.species]() {
    return Promise;
  }

  onUse: (() => void) | null = null;

  // A Promise subclass's then() is what `await` calls, which is the point.
  // oxlint-disable-next-line unicorn/no-thenable
  override then<TResult1 = T, TResult2 = never>(
    onFulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    const onUse = this.onUse;
    if (onUse) {
      this.onUse = null;
      onUse();
    }
    return super.then(onFulfilled, onRejected);
  }
}

function ignoreRejection(): void {
  // The reader of the promise handles its rejection.
}

export function trackPromiseUse<T>(promise: Promise<T>, onUse: () => void): Promise<T> {
  const tracked = new UseTrackedPromise<T>((resolve, reject) => {
    promise.then(resolve, reject);
  });
  // As in Next.js, an unread promise that rejects (a hanging promise once its
  // render aborts) isn't an unhandled rejection. This handler bypasses the
  // tracking `then`.
  void Promise.prototype.then.call(tracked, undefined, ignoreRejection);
  tracked.onUse = onUse;
  return tracked;
}
