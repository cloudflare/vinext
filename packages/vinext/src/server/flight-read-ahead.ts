/**
 * A Flight stream read from now on, its chunks buffered until the returned
 * stream's reader asks for them.
 *
 * The Flight server writes rows only while its stream is read, and writes a
 * flush's import rows ahead of its model rows. A render whose stream is read
 * only after a wait (the SSR bundle's first import, the route's client
 * references) gets every row completed meanwhile in one flush, in another
 * order than a render read from the start, and its document embeds them so.
 *
 * The buffering is a read loop rather than a queuing strategy with an
 * unbounded `highWaterMark`: workerd accepts only an integer there and throws
 * "The value cannot be converted because it is not an integer" for
 * `Infinity`. Canceling the returned stream cancels the Flight stream.
 */
export function readFlightAhead(stream: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let canceled = false;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      // Not returned: the stream starts at once, while the loop reads.
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (canceled) return;
            if (done) break;
            controller.enqueue(value);
          }
          controller.close();
        } catch (error) {
          if (!canceled) controller.error(error);
        }
      })();
    },
    cancel(reason) {
      canceled = true;
      return reader.cancel(reason);
    },
  });
}
