import { makeThenableParams } from "../packages/vinext/src/shims/thenable-params.js";
import { createElement, type ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  MemoryCacheHandler,
  setCacheHandler as setDataCacheHandler,
} from "../packages/vinext/src/shims/cache.js";

import { registerCachedFunction } from "../packages/vinext/src/shims/cache-runtime.js";
import {
  snapshotFlightReply,
  flightArgumentsKey,
} from "../packages/vinext/src/shims/cache-flight-arguments.js";
// These tests read plain "use cache" entries from the handler they set, so it
// is plain "use cache"'s store too: a handler set from outside vinext is
// otherwise a data cache adapter, which plain "use cache" doesn't use.
function setCacheHandler(handler: Parameters<typeof setDataCacheHandler>[0]): void {
  setDataCacheHandler(handler);
  (globalThis as Record<PropertyKey, unknown>)[Symbol.for("vinext.useCacheDefaultHandler")] =
    handler;
}

const replyToCacheKey = async (reply: string | FormData) =>
  flightArgumentsKey(await snapshotFlightReply(reply));

const file = (name = "private.txt", content = "", lastModified = 111, type = "text/plain") =>
  new File([content], name, { lastModified, type });

describe("use cache argument identity", () => {
  beforeEach(() => setCacheHandler(new MemoryCacheHandler()));

  it("resolves a cache hit without waiting for another event-loop turn", async () => {
    const fn = vi.fn(async (locale: string) => ({ locale }));
    const cached = registerCachedFunction(fn, "test:hit-within-task");
    await cached("en");

    let hit: unknown;
    void cached("en").then((value) => {
      hit = value;
    });
    // React flushes a shell when its render task ends, so a hit that waits
    // for a later turn misses the shell. Draining microtasks never yields one.
    for (let i = 0; i < 1000 && hit === undefined; i++) await Promise.resolve();

    expect(hit).toEqual({ locale: "en" });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("snapshots the File that Flight emitted while other arguments are pending", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let read!: () => void;
    const observed = new Promise<void>((resolve) => {
      read = resolve;
    });
    let current = file("original", "A", 111);
    const input = {
      get "a:b"() {
        read();
        return current;
      },
    };
    const cached = registerCachedFunction(
      async (value: { "a:b": File }, _wait: Promise<void>) => ({
        name: value["a:b"].name,
        time: value["a:b"].lastModified,
      }),
      "test:binary-mutation",
    );
    const result = cached(input, pending);
    await observed;
    current = file("replacement", "B", 222);
    finish();
    expect(await result).toEqual({ name: "original", time: 111 });
    expect(await cached(input, Promise.resolve())).toEqual({ name: "replacement", time: 222 });
  });

  it.each(["", "private"])("resolves temporary references per invocation (%s)", async (variant) => {
    class Input {
      constructor(readonly label: string) {}
    }
    const first = new Input("first");
    const second = new Input("second");
    const fn = vi.fn(async (value: Input) => ({ value }));
    const cached = registerCachedFunction(fn, `test:temporary-return:${variant}`, variant);
    expect((await cached(first)).value).toBe(first);
    expect((await cached(second)).value).toBe(second);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("binds pass-through children to the current invocation on a hit", async () => {
    const fn = vi.fn(async ({ children }: { children: ReactElement }) =>
      createElement("section", null, children),
    );
    const cached = registerCachedFunction(fn, "test:passthrough-children");
    const alice = createElement("p", null, "ALICE_PRIVATE_SECRET");
    const guest = createElement("p", null, "PUBLIC_GUEST");
    const childOf = async (children: ReactElement) =>
      ((await cached({ children })) as ReactElement<{ children: unknown }>).props.children;

    expect(await childOf(alice)).toBe(alice);
    expect(await childOf(guest)).toBe(guest);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "strips untransported File properties before execution (reverse: %s)",
    async (reverse) => {
      const fn = vi.fn(async (value: File & { tenant?: string }) => ({
        name: value.name,
        tenant: value.tenant,
        text: await value.text(),
      }));
      const cached = registerCachedFunction(fn, "test:file-decoration");
      for (const tenant of reverse ? ["public", "private"] : ["private", "public"]) {
        expect(await cached(Object.assign(file(), { tenant }))).toEqual({
          name: "private.txt",
          tenant: undefined,
          text: "",
        });
      }
      expect(fn).toHaveBeenCalledTimes(1);
    },
  );

  it.each([false, true])(
    "normalizes File aliases outside Flight references (reverse: %s)",
    async (reverse) => {
      const fn = vi.fn(async (form: FormData, value: File) => form.get("file") === value);
      const cached = registerCachedFunction(fn, "test:form-alias");
      for (const same of reverse ? [false, true] : [true, false]) {
        const value = file();
        const form = new FormData();
        form.append("file", same ? value : file());
        expect(await cached(form, value)).toBe(false);
      }
      expect(fn).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["colon", "getter", "iterable"])("keys File and Blob bytes through %s", async (kind) => {
    const wrap = (value: Blob) =>
      kind === "colon"
        ? { "a:b": value }
        : kind === "getter"
          ? {
              get "a:b"() {
                return value;
              },
            }
          : {
              *[Symbol.iterator]() {
                yield value;
              },
            };
    const fn = vi.fn(async (_value: unknown) => crypto.randomUUID());
    const cached = registerCachedFunction(fn, "test:binary-path");
    // A Blob reaches the multipart reply as a File named "blob".
    const first = await cached(wrap(file("blob", "X", 111, "")));
    expect(await cached(wrap(file("blob", "X", 222, "")))).toBe(first);
    expect(await cached(wrap(new Blob(["X"])))).toBe(first);
    expect(await cached(wrap(file("other", "X", 111, "")))).not.toBe(first);
    const blob = await cached(wrap(new Blob(["Y"])));
    expect(blob).not.toBe(first);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await cached(wrap(new Blob(["Y"])))).toBe(blob);
    expect(fn).toHaveBeenCalledTimes(3);
  });

  const describeFile = async (value: File) => ({
    name: value.name,
    lastModified: value.lastModified,
    type: value.type,
    text: await value.text(),
  });

  it("distinguishes File bytes and reuses identical files", async () => {
    const fn = vi.fn(describeFile);
    const cached = registerCachedFunction(fn, "test:file");
    const first = await cached(file());
    expect(await cached(file("private.txt", "X"))).not.toEqual(first);
    expect(await cached(file())).toEqual(first);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  // Like Next.js (use-cache-wrapper.ts, `encodeFormData`), a File's name and
  // MIME type are keyed with its bytes, since the cached function observes them.
  it.each([
    ["name", () => file("public.txt")],
    ["type", () => file("private.txt", "", 111, "application/pdf")],
  ])("serves a File differing only in %s its own entry", async (_label, different) => {
    const fn = vi.fn(describeFile);
    const cached = registerCachedFunction(fn, "test:file-metadata");
    const first = await cached(file());
    const second = different();
    const expected = { ...(await describeFile(second)), lastModified: 111 };
    expect(first).not.toEqual(expected);
    expect(await cached(second)).toEqual(expected);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  // lastModified defaults to the construction time and does not survive a
  // multipart submission, so Next.js leaves it out of the key.
  it("reuses the entry for a File differing only in timestamp", async () => {
    const fn = vi.fn(describeFile);
    const cached = registerCachedFunction(fn, "test:file-timestamp");
    const first = await cached(file());
    expect(await cached(file("private.txt", "", 333))).toEqual(first);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["object", (value: File) => ({ nested: [value] })],
    ["map", (value: File) => new Map([["file", value]])],
    ["set", (value: File) => new Set([value])],
    ["promise", (value: File) => Promise.resolve(value)],
    [
      "FormData",
      (value: File) => {
        const form = new FormData();
        form.append("upload", value);
        return form;
      },
    ],
  ])("keys File bytes, name and type, not timestamp, inside a %s", async (_label, wrap) => {
    const fn = vi.fn(async (_value: unknown) => crypto.randomUUID());
    const cached = registerCachedFunction(fn, "test:nested-file");
    const first = await cached(wrap(file()));
    expect(await cached(wrap(file("private.txt", "X")))).not.toBe(first);
    expect(await cached(wrap(file("public.txt")))).not.toBe(first);
    expect(await cached(wrap(file("private.txt", "", 111, "application/pdf")))).not.toBe(first);
    expect(await cached(wrap(file("private.txt", "", 333)))).toBe(first);
    expect(fn).toHaveBeenCalledTimes(4);
  });

  // Adapted from Next.js's "should cache complex args" regression:
  // https://github.com/vercel/next.js/blob/canary/test/e2e/app-dir/use-cache/use-cache.test.ts
  it.each([
    ["Blob", (n: number) => new Blob([new Uint8Array([n])])],
    ["ArrayBuffer", (n: number) => new Uint8Array([n]).buffer],
    ["typed array", (n: number) => new Uint8Array([n])],
    ["Date", (n: number) => new Date(n)],
    ["Map", (n: number) => new Map([["value", n]])],
    ["Set", (n: number) => new Set([n])],
    ["Map key", (n: number) => new Map([[n, "value"]])],
    ["nested Map/Set", (n: number) => new Map([["outer", new Set([new Map([["inner", n]])])]])],
  ])("preserves %s identity and stable repeat hits", async (_label, input) => {
    const fn = vi.fn(async (_value: unknown) => crypto.randomUUID());
    const cached = registerCachedFunction(fn, "test:built-in");
    const first = await cached(input(0xa1));
    expect(await cached(input(0xe2))).not.toBe(first);
    // Blob/typed-array transport wrappers receive a fresh timestamp each time.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(await cached(input(0xa1))).toBe(first);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["Blob", (bytes: Uint8Array<ArrayBuffer>) => new Blob([bytes])],
    ["File", (bytes: Uint8Array<ArrayBuffer>) => new File([bytes], "id.bin")],
    ["ArrayBuffer", (bytes: Uint8Array<ArrayBuffer>) => bytes.buffer],
    ["typed array", (bytes: Uint8Array<ArrayBuffer>) => bytes],
    ["DataView", (bytes: Uint8Array<ArrayBuffer>) => new DataView(bytes.buffer)],
    [
      "FormData",
      (bytes: Uint8Array<ArrayBuffer>) => {
        const form = new FormData();
        form.append("id", new Blob([bytes]));
        return form;
      },
    ],
  ])(
    "serves %s callers differing only in a trailing zero byte their own entries",
    async (_label, wrap) => {
      const short = () => new Uint8Array([0x44]);
      const long = () => new Uint8Array([0x44, 0x00]);
      for (const [first, second] of [
        [short, long],
        [long, short],
      ]) {
        setCacheHandler(new MemoryCacheHandler());
        const fn = vi.fn(async (value: unknown) => {
          const binary = value instanceof FormData ? value.get("id") : value;
          if (binary instanceof Blob) return binary.size;
          if (binary instanceof ArrayBuffer || ArrayBuffer.isView(binary)) return binary.byteLength;
          throw new Error("unexpected argument");
        });
        const cached = registerCachedFunction(fn, "test:binary-length");
        expect(await cached(wrap(first()))).toBe(first().length);
        expect(await cached(wrap(second()))).toBe(second().length);
        expect(fn).toHaveBeenCalledTimes(2);
      }
    },
  );

  it("serves each Map-scoped caller its own entry", async () => {
    const fn = vi.fn(async (scope: Map<string, string>) => `record:${scope.get("tenant")}`);
    const cached = registerCachedFunction(fn, "test:map-scope");
    expect(await cached(new Map([["tenant", "a"]]))).toBe("record:a");
    expect(await cached(new Map([["tenant", "b"]]))).toBe("record:b");
    expect(await cached(new Map([["tenant", "a"]]))).toBe("record:a");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("keys a Blob and a File with the same bytes alike, like Next.js", async () => {
    const fn = vi.fn(async (_value: Blob) => crypto.randomUUID());
    const cached = registerCachedFunction(fn, "test:blob-file");
    const blob = await cached(new Blob(["X"], { type: "text/plain" }));
    expect(await cached(file("blob", "X"))).toBe(blob);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("rejects inspecting temporary references like Next.js", async () => {
    class Input {
      #secret: string;
      constructor(secret: string) {
        this.#secret = secret;
      }
      get secret() {
        return this.#secret;
      }
    }
    const fn = vi.fn(async (value: Input) => value.secret);
    const cached = registerCachedFunction(fn, "test:class");
    await expect(cached(new Input("first"))).rejects.toThrow("Cannot access secret");
    await expect(cached(new Input("second"))).rejects.toThrow("Cannot access secret");
  });

  it("keeps nested params, shared references, and cycles intact while keying maps", async () => {
    const fn = vi.fn(async (_value: unknown) => crypto.randomUUID());
    const cached = registerCachedFunction(fn, "test:map-params");
    const input = (slug: string) => {
      const params = Object.assign(Promise.resolve({ slug }), { slug });
      const map = new Map<unknown, unknown>([[params, { params }]]);
      map.set("self", map);
      return map;
    };
    const first = await cached(input("private"));
    expect(await cached(input("public"))).not.toBe(first);
    expect(await cached(input("private"))).toBe(first);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it.each(["file", "blob"])("persists replay arguments for %s inputs", async (kind) => {
    const handler = new MemoryCacheHandler();
    const set = vi.spyOn(handler, "set");
    setCacheHandler(handler);
    const encodeInvocation = vi.fn(async () => "encrypted");
    const fn = vi.fn(async (_value: unknown) => "result");
    const cached = registerCachedFunction(fn, "test:replay-file", "", {
      serverReferenceId: "test#replay-file",
      encodeInvocation,
    });
    const input = kind === "file" ? file() : new Blob(["hello"]);
    await cached({ input });
    await cached({ input });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledTimes(1);
    const invocation = set.mock.calls[0]?.[2]?.cacheFunctionInvocation;
    expect(encodeInvocation).toHaveBeenCalledTimes(1);
    expect(invocation).toMatchObject({ encryptedArgs: "encrypted" });
  });

  it("persists the route's fetch settings with a replayable invocation", async () => {
    const { runWithFetchCache, setCurrentFetchCacheMode, setCurrentForceDynamicFetchDefault } =
      await import("../packages/vinext/src/shims/fetch-cache.js");
    const handler = new MemoryCacheHandler();
    const set = vi.spyOn(handler, "set");
    setCacheHandler(handler);
    const cached = registerCachedFunction(async () => "result", "test:replay-settings", "", {
      serverReferenceId: "test#replay-settings",
      encodeInvocation: async () => "encrypted",
    });
    await runWithFetchCache(async () => {
      setCurrentFetchCacheMode("force-no-store");
      setCurrentForceDynamicFetchDefault(true);
      await cached();
    });
    expect(set.mock.calls[0]?.[2]?.cacheFunctionInvocation).toMatchObject({
      fetchCacheMode: "force-no-store",
      forceDynamicFetchDefault: true,
    });
  });

  it.each(["strings", "files", "nested"])(
    "uses Flight multipart ordering for %s arguments",
    async (kind) => {
      const fn = vi.fn(async (_value: unknown) => crypto.randomUUID());
      const cached = registerCachedFunction(fn, "test:promise-order");
      async function call(reverse: boolean) {
        const resolvers: (() => void)[] = [];
        const args = ["a", "b"].map(
          (name) =>
            new Promise((resolve) => {
              resolvers.push(() =>
                resolve(
                  kind === "strings"
                    ? name
                    : kind === "files"
                      ? file(name)
                      : { nested: Promise.resolve(new Map([[name, file(name)]])) },
                ),
              );
            }),
        );
        const result = cached(args);
        for (const index of reverse ? [1, 0] : [0, 1]) {
          resolvers[index]!();
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        return result;
      }
      const first = await call(false);
      const reverse = await call(true);
      expect(reverse).not.toBe(first);
      expect(await call(false)).toBe(first);
      expect(fn).toHaveBeenCalledTimes(2);
    },
  );

  it("distinguishes equal-size File contents", async () => {
    const fn = vi.fn(async (input: File) => input.text());
    const cached = registerCachedFunction(fn, "test:file-same-size");
    expect(await cached(file("same.txt", "A"))).toBe("A");
    expect(await cached(file("same.txt", "B"))).toBe("B");
    expect(await cached(file("same.txt", "A"))).toBe("A");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("keys and executes arrays by index rather than their custom iterator", async () => {
    const fn = vi.fn(async (input: string[]) => input[0]);
    const cached = registerCachedFunction(fn, "test:array-iterator");
    const input = ["private"];
    Object.defineProperty(input, Symbol.iterator, {
      value: function* () {
        yield "public";
      },
    });
    expect(await cached(input)).toBe("private");
    expect(await cached(["public"])).toBe("public");
    expect(await cached(["private"])).toBe("private");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("keys resolved files and drops promise decorations like Next.js", async () => {
    const fn = vi.fn(async (input: Promise<File> & { label: string }) => ({
      name: (await input).name,
      label: input.label,
    }));
    const cached = registerCachedFunction(fn, "test:augmented-promise");
    const input = (name: string, label = "same") =>
      Object.assign(Promise.resolve(file(name, name)), { label });
    expect(await cached(input("private"))).toEqual({ name: "private", label: undefined });
    expect(await cached(input("public"))).toEqual({ name: "public", label: undefined });
    expect(await cached(input("private", "different"))).toEqual({
      name: "private",
      label: undefined,
    });
    await cached(input("private"));
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("includes reserved params names exposed only by awaiting params", async () => {
    const fn = vi.fn(
      async (params: Promise<{ slug: string; value: string }>) => (await params).value,
    );
    const cached = registerCachedFunction(fn, "test:reserved-params");
    expect(await cached(makeThenableParams({ slug: "same", value: "private" }))).toBe("private");
    expect(await cached(makeThenableParams({ slug: "same", value: "public" }))).toBe("public");
    expect(await cached(makeThenableParams({ slug: "same", value: "private" }))).toBe("private");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("keeps user status/value fields separate from the key transport promise", async () => {
    const fn = vi.fn(async (input: Promise<File>) => (await input).name);
    const cached = registerCachedFunction(fn, "test:promise-status");
    const input = (name: string) =>
      Object.assign(Promise.resolve(file(name, name)), { status: "fulfilled", value: "same" });
    expect(await cached(input("private"))).toBe("private");
    expect(await cached(input("public"))).toBe("public");
    expect(await cached(input("private"))).toBe("private");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("normalizes Date aliases and invalid Dates to Flight's decoded values", async () => {
    const fn = vi.fn(async (input: { first: Date; second: Date } | Date | null) => {
      if (input === null) return "null";
      if (input instanceof Date) return "date";
      return input.first === input.second;
    });
    const cached = registerCachedFunction(fn, "test:date-shape");
    const date = new Date(0);
    expect(await cached({ first: date, second: date })).toBe(false);
    expect(await cached({ first: new Date(0), second: new Date(0) })).toBe(false);
    expect(await cached(new Date(NaN))).toBe("null");
    expect(await cached(null)).toBe("null");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("executes the toJSON representation that Flight keys", async () => {
    const fn = vi.fn(async (input: { secret: string }) => input.secret);
    const cached = registerCachedFunction(fn, "test:to-json");
    const input = (secret: string) => ({ secret, toJSON: () => ({ public: "same" }) });
    expect(await cached(input("private"))).toBeUndefined();
    expect(await cached(input("public"))).toBeUndefined();
    expect(await cached(input("private"))).toBeUndefined();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("executes custom thenables through Flight's decoded promise", async () => {
    const fn = vi.fn(async (input: PromiseLike<Uint8Array>) => (await input).byteOffset);
    const cached = registerCachedFunction(fn, "test:own-then");
    const input = (view: Uint8Array) =>
      ({
        // eslint-disable-next-line unicorn/no-thenable
        then: (callback: (value: Uint8Array) => unknown) => callback(view),
      }) as PromiseLike<Uint8Array>;
    expect(await cached(input(new Uint8Array([99, 1]).subarray(1)))).toBe(0);
    expect(await cached(input(new Uint8Array([1])))).toBe(0);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("distinguishes a promise's key envelope from a user supplied array", async () => {
    const fn = vi.fn(async (input: Promise<unknown> | unknown[]) => ({
      isPromise: input instanceof Promise,
      value: await input,
    }));
    const cached = registerCachedFunction(fn, "test:promise-envelope");
    expect(await cached(Promise.resolve("value"))).toEqual({ isPromise: true, value: "value" });
    expect(await cached(Promise.resolve(["value", {}]))).toEqual({
      isPromise: true,
      value: ["value", {}],
    });
    expect(await cached(["value", {}])).toEqual({ isPromise: false, value: ["value", {}] });
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it.each([
    Int8Array,
    Uint8Array,
    Uint8ClampedArray,
    Int16Array,
    Uint16Array,
    Int32Array,
    Uint32Array,
    Float32Array,
    Float64Array,
  ])("normalizes %s view offsets and backing buffers before execution", async (Type) => {
    const fn = vi.fn(async (input: InstanceType<typeof Type>) => ({
      offset: input.byteOffset,
      bytes: [...new Uint8Array(input.buffer)],
      type: input.constructor.name,
    }));
    const cached = registerCachedFunction(fn, `test:view:${Type.name}`);
    const backing = new Type([99, 1]);
    const view = backing.subarray(1);
    const standalone = new Type([1]);
    const first = await cached(view);
    expect(first).toEqual({
      offset: 0,
      bytes: [...new Uint8Array(standalone.buffer)],
      type: Type.name,
    });
    expect(await cached(standalone)).toEqual(first);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(view.byteOffset).toBe(Type.BYTES_PER_ELEMENT);
    expect(backing[0]).toBe(99);
  });

  it.each([BigInt64Array, BigUint64Array])("normalizes %s views", async (Type) => {
    const fn = vi.fn(async (input: BigInt64Array | BigUint64Array) => ({
      offset: input.byteOffset,
      bytes: [...new Uint8Array(input.buffer)],
    }));
    const cached = registerCachedFunction(fn, `test:view:${Type.name}`);
    const first = await cached(new Type([99n, 1n]).subarray(1));
    expect(first).toEqual({ offset: 0, bytes: [...new Uint8Array(new Type([1n]).buffer)] });
    expect(await cached(new Type([1n]))).toEqual(first);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("normalizes DataView to its Flight representation", async () => {
    const fn = vi.fn(async (input: DataView) => ({
      offset: input.byteOffset,
      bytes: [...new Uint8Array(input.buffer)],
    }));
    const cached = registerCachedFunction(fn, "test:data-view");
    expect(await cached(new DataView(new Uint8Array([99, 1]).buffer, 1))).toEqual({
      offset: 0,
      bytes: [1],
    });
    expect(await cached(new DataView(new Uint8Array([1]).buffer))).toEqual({
      offset: 0,
      bytes: [1],
    });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("uses Buffer's native toJSON representation like Next.js", async () => {
    const fn = vi.fn(async (value: unknown) => value);
    const cached = registerCachedFunction(fn, "test:buffer");
    expect(await cached(Buffer.from([99, 1]).subarray(1))).toEqual({ type: "Buffer", data: [1] });
    expect(await cached(Buffer.from([1]))).toEqual({ type: "Buffer", data: [1] });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("uses Flight semantics for views, promise fields and cyclic collections", async () => {
    const fn = vi.fn(
      async (input: {
        params: Promise<{ view: Uint8Array }> & { view: Uint8Array };
        map: Map<unknown, unknown>;
      }) => {
        const resolved = await input.params;
        return {
          offset: resolved.view.byteOffset,
          bytes: [...new Uint8Array(resolved.view.buffer)],
          aliases: input.map.get(resolved.view) === input.params,
          cycle: input.map.get("self") === input.map,
        };
      },
    );
    const cached = registerCachedFunction(fn, "test:nested-views");
    const input = (view: Uint8Array) => {
      const params = Object.assign(Promise.resolve({ view }), { view });
      const map = new Map<unknown, unknown>([[view, params]]);
      map.set("self", map);
      return { params, map };
    };
    const first = await cached(input(new Uint8Array([99, 1]).subarray(1)));
    expect(first).toEqual({ offset: 0, bytes: [1], aliases: true, cycle: false });
    expect(await cached(input(new Uint8Array([1])))).toEqual(first);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe("binary cache key framing", () => {
  it("distinguishes delimiter-containing strings from multiple entries", async () => {
    const first = new FormData();
    first.append("a", "x\0b=s:y");
    const second = new FormData();
    second.append("a", "x");
    second.append("b", "y");
    expect(await replyToCacheKey(first)).not.toBe(await replyToCacheKey(second));
  });

  it.each([false, true])(
    "preserves observable FormData ordering (duplicate names: %s)",
    async (duplicate) => {
      const first = new FormData();
      first.append("a", "1");
      first.append(duplicate ? "a" : "b", "2");
      const second = new FormData();
      second.append(duplicate ? "a" : "b", "2");
      second.append("a", "1");
      expect(await replyToCacheKey(first)).not.toBe(await replyToCacheKey(second));
    },
  );

  const binaryReply = (bytes: number[]) => {
    const form = new FormData();
    form.append("0", new Blob([new Uint8Array(bytes)]));
    return form;
  };

  it.each([
    [[0x44], [0x44, 0x00]],
    [[0x44], [0x00, 0x44]],
    [[], [0x00]],
  ])("keys binary entries by their exact bytes (%j vs %j)", async (first, second) => {
    expect(await replyToCacheKey(binaryReply(first))).not.toBe(
      await replyToCacheKey(binaryReply(second)),
    );
  });

  it("distinguishes a binary entry from a string entry", async () => {
    const text = new FormData();
    text.append("0", "D");
    expect(await replyToCacheKey(binaryReply([0x44]))).not.toBe(await replyToCacheKey(text));
  });
});
