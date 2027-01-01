// Splits a stored body into its response metadata prefix and the response body after it.
export async function readBodyPrefix(
  body: ReadableStream<Uint8Array>,
  prefixLength: number,
): Promise<{ prefix: Uint8Array; remainder: ReadableStream<Uint8Array> }> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    while (length < prefixLength) {
      const { done, value } = await reader.read();
      if (done) {
        throw new Error("R2 response metadata prefix is incomplete");
      }
      chunks.push(value);
      length += value.byteLength;
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  }

  const buffered = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    buffered.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const leftover = buffered.subarray(prefixLength);
  return {
    prefix: buffered.subarray(0, prefixLength),
    remainder: new ReadableStream<Uint8Array>({
      start(controller) {
        if (leftover.byteLength) controller.enqueue(leftover);
      },
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    }),
  };
}
