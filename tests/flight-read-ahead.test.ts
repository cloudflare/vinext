import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { readFlightAhead } from "../packages/vinext/src/server/flight-read-ahead.js";
import { trackStreamCompletion } from "../packages/vinext/src/server/app-page-staged-prerender.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function readAll(stream: ReadableStream<Uint8Array>): Promise<string> {
  let text = "";
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text;
    text += decoder.decode(value, { stream: true });
  }
}

/** A source that counts its pulls, with `rows` to hand out. */
function countingSource(rows: string[]) {
  const state = { pulls: 0, canceledWith: undefined as unknown };
  const stream = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        state.pulls++;
        const row = rows.shift();
        if (row === undefined) controller.close();
        else controller.enqueue(encoder.encode(row));
      },
      cancel(reason) {
        state.canceledWith = reason;
      },
    },
    // The Flight server's stream: it writes only while pulled.
    { highWaterMark: 0 },
  );
  return { stream, state };
}

/** Lets the read loop run. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// workerd rejects a queuing strategy whose highWaterMark isn't an integer
// ("The value cannot be converted because it is not an integer"), where Node
// accepts Infinity. Stand in for it while each case runs.
const NativeReadableStream = globalThis.ReadableStream;
const NativeTransformStream = globalThis.TransformStream;
const assertWorkerdStrategy = (strategy: QueuingStrategy | undefined) => {
  if (strategy?.highWaterMark !== undefined && !Number.isInteger(strategy.highWaterMark)) {
    throw new TypeError("The value cannot be converted because it is not an integer.");
  }
};

beforeEach(() => {
  globalThis.ReadableStream = class extends NativeReadableStream<unknown> {
    constructor(source?: UnderlyingSource<unknown>, strategy?: QueuingStrategy<unknown>) {
      assertWorkerdStrategy(strategy);
      super(source, strategy);
    }
  } as unknown as typeof ReadableStream;
  globalThis.TransformStream = class extends NativeTransformStream<unknown, unknown> {
    constructor(
      transformer?: Transformer<unknown, unknown>,
      writableStrategy?: QueuingStrategy<unknown>,
      readableStrategy?: QueuingStrategy<unknown>,
    ) {
      assertWorkerdStrategy(writableStrategy);
      assertWorkerdStrategy(readableStrategy);
      super(transformer, writableStrategy, readableStrategy);
    }
  } as unknown as typeof TransformStream;
});

afterEach(() => {
  globalThis.ReadableStream = NativeReadableStream;
  globalThis.TransformStream = NativeTransformStream;
});

describe("readFlightAhead", () => {
  it("reads the whole source before anything reads the returned stream", async () => {
    const { stream, state } = countingSource(["1:a\n", "2:b\n", "0:c\n"]);

    const ahead = readFlightAhead(stream);
    await settle();

    // Three rows and the close.
    expect(state.pulls).toBe(4);
    expect(await readAll(ahead)).toBe("1:a\n2:b\n0:c\n");
  });

  it("cancels the source when the returned stream is canceled", async () => {
    const { stream, state } = countingSource([]);
    const pending = new NativeReadableStream<Uint8Array>({
      cancel: (reason) => stream.cancel(reason),
    });

    const ahead = readFlightAhead(pending);
    await ahead.cancel("client went away");

    expect(state.canceledWith).toBe("client went away");
  });

  it("errors the returned stream when the source errors", async () => {
    const failure = new Error("render failed");
    const source = new NativeReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(failure);
      },
    });

    await expect(readAll(readFlightAhead(source))).rejects.toBe(failure);
  });
});

// A prerender's stream tracker reads ahead the same way, and prerenders run in
// workerd for Cloudflare builds.
describe("trackStreamCompletion", () => {
  it("reads the whole render and knows its end before anything reads it", async () => {
    const { stream, state } = countingSource(["1:a\n", "0:b\n"]);

    const tracked = trackStreamCompletion(stream);
    await settle();

    expect(state.pulls).toBe(3);
    expect(tracked.isComplete()).toBe(true);
    expect(await readAll(tracked.stream)).toBe("1:a\n0:b\n");
  });

  it("cancels the render when the tracked stream is canceled", async () => {
    const { stream, state } = countingSource([]);
    const pending = new NativeReadableStream<Uint8Array>({
      cancel: (reason) => stream.cancel(reason),
    });

    const tracked = trackStreamCompletion(pending);
    await tracked.stream.cancel("prerender aborted");
    await settle();

    expect(state.canceledWith).toBe("prerender aborted");
    expect(tracked.isComplete()).toBe(true);
  });
});
