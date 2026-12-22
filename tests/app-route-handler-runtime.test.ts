import { describe, expect, it } from "vite-plus/test";
import {
  buildRouteHandlerAllowHeader,
  collectRouteHandlerMethods,
  createTrackedAppRouteRequest,
  isKnownDynamicAppRoute,
  markKnownDynamicAppRoute,
} from "../packages/vinext/src/server/app-route-handler-runtime.js";
import { NextRequest, NextURL } from "../packages/vinext/src/shims/server.js";

describe("app route handler runtime helpers", () => {
  it("collects exported route handler methods and auto-adds HEAD for GET", () => {
    const methods = collectRouteHandlerMethods({
      GET() {},
      POST() {},
      default() {},
    });

    expect(methods).toEqual(["GET", "POST", "HEAD"]);
    expect(buildRouteHandlerAllowHeader(methods)).toBe("GET, HEAD, OPTIONS, POST");
  });

  it("tracks direct request.headers access", () => {
    const accesses: string[] = [];
    const tracked = createTrackedAppRouteRequest(
      new Request("https://example.com/demo", {
        headers: { "x-test-ping": "pong" },
      }),
      {
        onDynamicAccess(access) {
          accesses.push(access);
        },
      },
    );

    expect(tracked.request.headers.get("x-test-ping")).toBe("pong");
    expect(tracked.didAccessDynamicRequest()).toBe(true);
    expect(accesses).toEqual(["request.headers"]);
  });

  it("stubs request-specific fields for force-static route handlers", () => {
    const accesses: string[] = [];
    const options = {
      basePath: "",
      requestMode: "force-static" as const,
      onDynamicAccess(access: string) {
        accesses.push(access);
      },
    };
    const tracked = createTrackedAppRouteRequest(
      new Request("https://tenant.example.com/demo?secret=from-user", {
        headers: {
          "cf-connecting-ip": "203.0.113.10",
          "cf-ipcountry": "AU",
          cookie: "session=abc",
          "x-test-ping": "pong",
        },
      }),
      options,
    );

    expect(tracked.request.headers.get("x-test-ping")).toBeNull();
    expect(typeof tracked.request.headers.set).toBe("function");
    expect(() => tracked.request.headers.set("x-test-ping", "mutated")).toThrow(
      "Headers cannot be modified",
    );
    expect(tracked.request.headers.get("x-test-ping")).toBeNull();
    expect(tracked.request.cookies.get("session")).toBeUndefined();
    expect(tracked.request.ip).toBeUndefined();
    expect(tracked.request.geo).toBeUndefined();
    expect(tracked.request.url).toBe("http://localhost:3000/demo");
    expect(tracked.request.nextUrl.href).toBe("http://localhost:3000/demo");
    expect(tracked.request.nextUrl.search).toBe("");
    expect(tracked.request.nextUrl.searchParams.get("secret")).toBeNull();
    expect(tracked.didAccessDynamicRequest()).toBe(false);
    expect(accesses).toEqual([]);
  });

  it("removes credentials from force-static route handler URLs", () => {
    const request = new NextRequest("https://tenant.example.com/demo");
    Object.defineProperty(request, "nextUrl", {
      configurable: true,
      value: new NextURL("https://user:pass@tenant.example.com/demo?secret=from-user#fragment"),
    });
    const tracked = createTrackedAppRouteRequest(request, {
      requestMode: "force-static",
    });

    expect(tracked.request.url).toBe("http://localhost:3000/demo");
    expect(tracked.request.nextUrl.href).toBe("http://localhost:3000/demo");
  });

  it("stubs body-reading APIs for force-static route handlers", async () => {
    const accesses: string[] = [];
    const createTrackedPost = () =>
      createTrackedAppRouteRequest(
        new Request("https://example.com/demo", {
          method: "POST",
          body: JSON.stringify({ secret: "from-user" }),
          headers: { "content-type": "application/json" },
        }),
        {
          requestMode: "force-static",
          onDynamicAccess(access) {
            accesses.push(access);
          },
        },
      );

    expect(createTrackedPost().request.body).toBeNull();
    await expect(createTrackedPost().request.text()).resolves.toBe("");
    await expect(createTrackedPost().request.arrayBuffer()).resolves.toHaveProperty(
      "byteLength",
      0,
    );
    await expect(createTrackedPost().request.blob()).resolves.toHaveProperty("size", 0);
    await expect(createTrackedPost().request.bytes()).resolves.toHaveLength(0);
    await expect(createTrackedPost().request.json()).rejects.toThrow();
    await expect(createTrackedPost().request.formData()).rejects.toThrow();
    expect(accesses).toEqual([]);
  });

  it("seals force-static route handler request cookies", () => {
    const tracked = createTrackedAppRouteRequest(new Request("https://example.com/demo"), {
      requestMode: "force-static",
    });

    expect(typeof tracked.request.cookies.set).toBe("function");
    expect(typeof tracked.request.cookies.delete).toBe("function");
    expect(typeof tracked.request.cookies.clear).toBe("function");
    expect(() => tracked.request.cookies.set("session", "abc")).toThrow(
      "Cookies can only be modified",
    );
    expect(() => tracked.request.cookies.delete("session")).toThrow("Cookies can only be modified");
    expect(() => tracked.request.cookies.clear()).toThrow("Cookies can only be modified");
  });

  it("throws on dynamic request access for dynamic error route handlers", () => {
    const expectedMessage = (expression?: string): string =>
      `Route /private with \`dynamic = "error"\` couldn't be rendered statically because it used ${expression ?? "a dynamic request API"}. See more info here: https://nextjs.org/docs/app/building-your-application/rendering/static-and-dynamic#dynamic-rendering`;
    const tracked = createTrackedAppRouteRequest(
      new Request("https://example.com/private?token=secret", {
        method: "POST",
        body: "payload",
      }),
      {
        requestMode: "error",
        staticGenerationErrorMessage: expectedMessage,
      },
    );

    expect(() => tracked.request.headers).toThrow(expectedMessage("request.headers"));
    expect(() => tracked.request.cookies).toThrow(expectedMessage("request.cookies"));
    expect(() => tracked.request.url).toThrow(expectedMessage("request.url"));
    expect(() => tracked.request.ip).toThrow(expectedMessage("request.ip"));
    expect(() => tracked.request.geo).toThrow(expectedMessage("request.geo"));
    expect(() => Reflect.get(tracked.request, "body")).toThrow(expectedMessage("request.body"));
    expect(() => Reflect.get(tracked.request, "blob")).toThrow(expectedMessage("request.blob"));
    expect(() => Reflect.get(tracked.request, "bytes")).toThrow(expectedMessage("request.bytes"));
    expect(() => Reflect.get(tracked.request, "json")).toThrow(expectedMessage("request.json"));
    expect(() => Reflect.get(tracked.request, "text")).toThrow(expectedMessage("request.text"));
    expect(() => Reflect.get(tracked.request, "arrayBuffer")).toThrow(
      expectedMessage("request.arrayBuffer"),
    );
    expect(() => Reflect.get(tracked.request, "formData")).toThrow(
      expectedMessage("request.formData"),
    );

    expect(() => tracked.request.nextUrl.search).toThrow(expectedMessage("nextUrl.search"));
    expect(() => tracked.request.nextUrl.searchParams).toThrow(
      expectedMessage("nextUrl.searchParams"),
    );
    expect(() => tracked.request.nextUrl.href).toThrow(expectedMessage("nextUrl.href"));
    expect(() => tracked.request.nextUrl.origin).toThrow(expectedMessage("nextUrl.origin"));
    expect(() => Reflect.get(tracked.request.nextUrl, "toString")).toThrow(
      expectedMessage("nextUrl.toString"),
    );

    const clonedRequest = tracked.request.clone();
    expect(() => clonedRequest.headers).toThrow(expectedMessage("request.headers"));

    const clonedNextUrl = tracked.request.nextUrl.clone();
    expect(() => clonedNextUrl.search).toThrow(expectedMessage("nextUrl.search"));
  });

  it("keeps request.signal following the host signal after GC", async () => {
    // Undici's Request follows its input's signal through a WeakRef, so a
    // handler that only listened on request.signal lost the abort once GC
    // collected its request or a clone between it and the host signal.
    const v8 = await import("node:v8");
    const vm = await import("node:vm");
    v8.setFlagsFromString("--expose-gc");
    const gc = vm.runInNewContext("gc") as () => void;

    const host = new AbortController();
    let reason: unknown;
    (() => {
      const inbound = new Request("https://example.com/stream", { signal: host.signal });
      const tracked = createTrackedAppRouteRequest(new Request(inbound), { signal: host.signal });
      tracked.request.signal.addEventListener("abort", function (this: AbortSignal) {
        reason = this.reason;
      });
    })();
    for (let round = 0; round < 3; round += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      gc();
    }

    host.abort(new Error("client disconnected"));
    expect(reason).toBe(host.signal.reason);
  });

  it("tracks request.url access for query parsing", () => {
    const accesses: string[] = [];
    const tracked = createTrackedAppRouteRequest(
      new Request("https://example.com/demo?ping=from-url"),
      {
        onDynamicAccess(access) {
          accesses.push(access);
        },
      },
    );

    const url = new URL(tracked.request.url);

    expect(url.searchParams.get("ping")).toBe("from-url");
    expect(tracked.didAccessDynamicRequest()).toBe(true);
    expect(accesses).toEqual(["request.url"]);
  });

  it("normalizes request.url through nextUrl for stripped internal app route requests", () => {
    // The App Router routing layer strips basePath before route handlers run,
    // so createTrackedAppRouteRequest re-adds the configured prefix. Route
    // handlers then observe the original URL Next.js would hand them:
    // request.url / nextUrl.href carry the basePath prefix, while
    // nextUrl.pathname stays basePath- and locale-free and nextUrl.basePath
    // reports the configured value (getNextPathnameInfo semantics).
    const tracked = createTrackedAppRouteRequest(
      new Request("https://example.com/fr/demo?ping=from-url"),
      {
        basePath: "/base",
        i18n: { locales: ["en", "fr"], defaultLocale: "en" },
      },
    );

    expect(tracked.request.nextUrl.basePath).toBe("/base");
    expect(tracked.request.nextUrl.pathname).toBe("/demo");
    expect(tracked.request.nextUrl.href).toBe("https://example.com/base/fr/demo?ping=from-url");
    expect(tracked.request.url).toBe("https://example.com/base/fr/demo?ping=from-url");
  });

  it("transfers the request body when re-adding basePath instead of teeing it", async () => {
    const request = new Request("https://example.com/demo", {
      body: JSON.stringify({ ok: true }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    const tracked = createTrackedAppRouteRequest(request, { basePath: "/base" });

    await expect(tracked.request.json()).resolves.toEqual({ ok: true });
    // Cloning to re-add the prefix would tee the body, and the branch left on
    // the incoming request buffers the whole upload in memory because nothing
    // reads or cancels it.
    expect(request.bodyUsed).toBe(true);
  });

  it("preserves Workers cf metadata when re-adding basePath", () => {
    const request = new Request("https://example.com/demo");
    const cf = { country: "AU" };
    Object.defineProperty(request, "cf", { value: cf, enumerable: true });

    const tracked = createTrackedAppRouteRequest(request, { basePath: "/base" });

    expect(tracked.request.url).toBe("https://example.com/base/demo");
    expect(Reflect.get(tracked.request, "cf")).toBe(cf);
  });

  it("preserves Workers cf metadata when applying middleware request headers", () => {
    const request = new Request("https://example.com/demo");
    const cf = { country: "AU" };
    Object.defineProperty(request, "cf", { value: cf, enumerable: true });

    const tracked = createTrackedAppRouteRequest(request, {
      middlewareHeaders: new Headers({
        "x-middleware-override-headers": "x-added",
        "x-middleware-request-x-added": "from-middleware",
      }),
    });

    expect(tracked.request.headers.get("x-added")).toBe("from-middleware");
    expect(Reflect.get(tracked.request, "cf")).toBe(cf);
  });

  it("tracks request.ip and request.geo access", () => {
    const accesses: string[] = [];
    const tracked = createTrackedAppRouteRequest(
      new Request("https://example.com/demo", {
        headers: {
          "cf-connecting-ip": "203.0.113.10",
          "cf-ipcountry": "AU",
        },
      }),
      {
        onDynamicAccess(access) {
          accesses.push(access);
        },
      },
    );

    // Without proxy trust or Cloudflare metadata the headers are ignored, but
    // reading ip/geo is still dynamic request access, and so is their read of
    // the absent cf.
    expect(tracked.request.ip).toBeUndefined();
    expect(tracked.request.geo).toBeUndefined();
    expect(tracked.didAccessDynamicRequest()).toBe(true);
    expect(accesses).toEqual(["request.ip", "request.cf", "request.geo", "request.cf"]);
  });

  it("reads request.ip and request.geo from Cloudflare metadata", () => {
    const request = new Request("https://example.com/demo", {
      headers: { "cf-connecting-ip": "203.0.113.10", "cf-ipcountry": "US" },
    });
    Object.defineProperty(request, "cf", {
      value: { country: "AU", city: "Sydney" },
      enumerable: true,
      configurable: true,
    });
    const accesses: string[] = [];
    const tracked = createTrackedAppRouteRequest(request, {
      onDynamicAccess(access) {
        accesses.push(access);
      },
    });

    expect(tracked.request.ip).toBe("203.0.113.10");
    expect(tracked.request.geo).toEqual({ country: "AU", city: "Sydney" });
    expect(tracked.didAccessDynamicRequest()).toBe(true);
    // The getters' own read of request.headers is not the handler's, so it is
    // not tracked (or rejected inside a cache scope); their read of cf is.
    expect(accesses).toEqual(["request.ip", "request.cf", "request.geo", "request.cf"]);
  });

  it("treats request.cf as dynamic request state", () => {
    const cf = { country: "AU" };
    const createRequest = () => {
      const request = new Request("https://example.com/demo");
      Object.defineProperty(request, "cf", { value: cf, enumerable: true });
      return request;
    };
    const accesses: string[] = [];
    const tracked = createTrackedAppRouteRequest(createRequest(), {
      onDynamicAccess(access) {
        accesses.push(access);
      },
    });

    expect(Reflect.get(tracked.request, "cf")).toBe(cf);
    expect(tracked.didAccessDynamicRequest()).toBe(true);
    expect(accesses).toEqual(["request.cf"]);

    const absentAccesses: string[] = [];
    const withoutCf = createTrackedAppRouteRequest(new Request("https://example.com/demo"), {
      onDynamicAccess(access) {
        absentAccesses.push(access);
      },
    });
    expect(Reflect.get(withoutCf.request, "cf")).toBeUndefined();
    expect(withoutCf.didAccessDynamicRequest()).toBe(true);
    expect(absentAccesses).toEqual(["request.cf"]);

    const forceStatic = createTrackedAppRouteRequest(createRequest(), {
      requestMode: "force-static",
    });
    expect(Reflect.get(forceStatic.request, "cf")).toBeUndefined();
    expect(forceStatic.didAccessDynamicRequest()).toBe(false);

    const dynamicError = createTrackedAppRouteRequest(createRequest(), {
      requestMode: "error",
      staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
    });
    expect(() => Reflect.get(dynamicError.request, "cf")).toThrow("dynamic access: request.cf");
  });

  it("applies the request policy to an own request.cf without metadata", () => {
    for (const createInput of [
      () => new Request("https://example.com/demo"),
      () => new NextRequest("https://example.com/demo"),
    ]) {
      for (const writable of [false, true]) {
        const createRequest = () => {
          const request = createInput();
          Object.defineProperty(request, "cf", {
            value: undefined,
            writable,
            enumerable: true,
            configurable: true,
          });
          return request;
        };

        const tracked = createTrackedAppRouteRequest(createRequest());
        expect(Reflect.get(tracked.request, "cf")).toBeUndefined();
        expect(tracked.didAccessDynamicRequest()).toBe(true);
        expect(Object.keys(tracked.request)).toContain("cf");

        const cloneSource = createTrackedAppRouteRequest(createRequest());
        const cloned = cloneSource.request.clone();
        expect(cloneSource.didAccessDynamicRequest()).toBe(false);
        expect(Reflect.get(cloned, "cf")).toBeUndefined();
        expect(cloneSource.didAccessDynamicRequest()).toBe(true);

        const forceStatic = createTrackedAppRouteRequest(createRequest(), {
          requestMode: "force-static",
        });
        expect(Reflect.get(forceStatic.request, "cf")).toBeUndefined();
        expect(forceStatic.didAccessDynamicRequest()).toBe(false);

        const dynamicError = createTrackedAppRouteRequest(createRequest(), {
          requestMode: "error",
          staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
        });
        expect(() => Reflect.get(dynamicError.request, "cf")).toThrow("dynamic access: request.cf");
      }
    }
  });

  it("leaves request.cf untouched for force-dynamic route handlers", () => {
    for (const value of [undefined, { country: "AU" }]) {
      const request = new NextRequest("https://example.com/demo");
      const descriptor = { value, writable: true, enumerable: true, configurable: true };
      Object.defineProperty(request, "cf", descriptor);
      const accesses: string[] = [];
      const tracked = createTrackedAppRouteRequest(request, {
        requestMode: "force-dynamic",
        onDynamicAccess(access) {
          accesses.push(access);
        },
      });

      expect(tracked.request).toBe(request);
      expect(Object.getOwnPropertyDescriptor(tracked.request, "cf")).toEqual(descriptor);
      expect(Reflect.get(tracked.request, "cf")).toBe(value);
      expect(Reflect.set(tracked.request, "cf", "replaced")).toBe(true);
      expect(Reflect.get(tracked.request, "cf")).toBe("replaced");
      expect(accesses).toEqual([]);
      expect(tracked.didAccessDynamicRequest()).toBe(false);
    }
  });

  it("assigns request.cf as a plain request does, and reads it through the policy", () => {
    const url = "https://example.com/demo";
    const assigned = { country: "NZ" };
    let setterValue: unknown;
    const descriptors: [string, PropertyDescriptor, boolean][] = [
      [
        "a writable cf without metadata",
        { value: undefined, writable: true, enumerable: true, configurable: true },
        true,
      ],
      [
        "a writable cf with metadata",
        { value: { country: "AU" }, writable: true, enumerable: true, configurable: true },
        true,
      ],
      [
        "a cf accessor with a setter",
        {
          get: () => setterValue,
          set: (value: unknown) => {
            setterValue = value;
          },
          enumerable: true,
          configurable: true,
        },
        true,
      ],
      [
        "a read-only cf",
        { value: { country: "AU" }, writable: false, enumerable: true, configurable: true },
        false,
      ],
      [
        "a cf getter without a setter",
        { get: () => ({ country: "AU" }), enumerable: true, configurable: true },
        false,
      ],
    ];

    for (const [name, descriptor, isWritable] of descriptors) {
      setterValue = undefined;
      const plain = Object.defineProperty(new NextRequest(url), "cf", descriptor);
      const accesses: string[] = [];
      const tracked = createTrackedAppRouteRequest(
        Object.defineProperty(new NextRequest(url), "cf", descriptor),
        {
          onDynamicAccess(access) {
            accesses.push(access);
          },
        },
      );

      expect(Reflect.set(plain, "cf", assigned), name).toBe(isWritable);
      setterValue = undefined;
      expect(Reflect.set(tracked.request, "cf", assigned), name).toBe(isWritable);
      expect(accesses, name).toEqual([]);
      if (isWritable) {
        expect(Reflect.get(tracked.request, "cf"), name).toBe(assigned);
        expect(Reflect.get(tracked.request.clone(), "cf"), name).toBe(assigned);
        expect(accesses, name).toContain("request.cf");
      }
    }

    // The policy still applies to a value the handler assigned.
    const errorRequest = createTrackedAppRouteRequest(
      Object.defineProperty(new NextRequest(url), "cf", descriptors[0][1]),
      {
        requestMode: "error",
        staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
      },
    ).request;
    expect(Reflect.set(errorRequest, "cf", assigned)).toBe(true);
    expect(() => Reflect.get(errorRequest, "cf")).toThrow("dynamic access: request.cf");
  });

  it("follows a plain request's cf receiver, freeze and clone semantics", () => {
    type CfRequest = NextRequest & { cf?: unknown };
    const url = "https://example.com/demo";
    const writable = {
      value: { country: "AU" },
      writable: true,
      enumerable: true,
      configurable: true,
    };
    const track = (descriptor: PropertyDescriptor): CfRequest =>
      createTrackedAppRouteRequest(Object.defineProperty(new Request(url), "cf", descriptor))
        .request;
    const plain = (descriptor: PropertyDescriptor): CfRequest =>
      Object.defineProperty(new NextRequest(url), "cf", descriptor);

    // A source accessor runs with the receiver as `this`, as on the plain
    // NextRequest it is copied to.
    const state = new WeakMap<object, unknown>();
    const receiverSensitive: PropertyDescriptor = {
      get(this: object) {
        return state.get(this) ?? "unset";
      },
      set(this: object, value: unknown) {
        state.set(this, value);
      },
      enumerable: true,
      configurable: true,
    };
    const input = Object.defineProperty(new Request(url), "cf", receiverSensitive);
    const plainAccessor: CfRequest = new NextRequest(input);
    const trackedAccessor: CfRequest = createTrackedAppRouteRequest(input).request;
    for (const request of [plainAccessor, trackedAccessor]) {
      request.cf = "own";
      expect(request.cf).toBe("own");
      const child = Object.create(request) as CfRequest;
      child.cf = "child";
      expect(child.cf).toBe("child");
      expect(request.cf).toBe("own");
      expect(state.has(input)).toBe(false);
    }

    // Assigning through an object inheriting from a writable cf gives that
    // object its own property, as on a plain request.
    for (const request of [plain(writable), track(writable)]) {
      const child = Object.create(request) as CfRequest;
      child.cf = "child";
      expect(Object.getOwnPropertyDescriptor(child, "cf")?.value).toBe("child");
      expect(request.cf).toEqual({ country: "AU" });
    }

    // Freezing the request makes a writable cf read-only.
    for (const request of [plain(writable), track(writable)]) {
      Object.freeze(request);
      expect(() => {
        request.cf = "replaced";
      }).toThrow(TypeError);
      expect(request.cf).toEqual({ country: "AU" });
    }
    // A transparent Proxy around the request replaces the request's value, and
    // a frozen request rejects an assignment through an inheriting object.
    for (const request of [plain(writable), track(writable)]) {
      expect(Reflect.set(new Proxy(request, {}), "cf", "proxied")).toBe(true);
      expect(request.cf).toBe("proxied");
      expect(Object.hasOwn(request, "cf")).toBe(true);
      Object.freeze(request);
      const child = Object.create(request) as CfRequest;
      expect(() => {
        child.cf = "child";
      }).toThrow(TypeError);
      expect(Object.hasOwn(child, "cf")).toBe(false);
    }
    // A Proxy whose defineProperty trap rejects the definition rejects the
    // assignment, and the request keeps its value.
    for (const request of [plain(writable), track(writable)]) {
      const defined: PropertyKey[] = [];
      const rejecting = new Proxy(request, {
        defineProperty(_target, key) {
          defined.push(key);
          return false;
        },
      });
      expect(() => {
        rejecting.cf = "proxied";
      }).toThrow(TypeError);
      expect(defined).toEqual(["cf"]);
      expect(request.cf).toEqual({ country: "AU" });
    }
    const sealed = Object.seal(track(writable));
    sealed.cf = "replaced";
    expect(sealed.cf).toBe("replaced");

    // A clone gets the request's current cf, not the one it started with.
    const deleted = track(writable);
    expect(Reflect.deleteProperty(deleted, "cf")).toBe(true);
    expect(Object.hasOwn(deleted.clone(), "cf")).toBe(false);
    expect(Reflect.get(deleted.clone(), "cf")).toBeUndefined();
    const redefined = track(writable);
    Object.defineProperty(redefined, "cf", { value: { country: "GB" }, configurable: true });
    expect(Reflect.get(redefined.clone(), "cf")).toEqual({ country: "GB" });
    const assigned = track(writable);
    assigned.cf = { country: "NZ" };
    expect(Reflect.get(assigned.clone(), "cf")).toEqual({ country: "NZ" });
    // A clone keeps the enumerability the handler gave the request's cf, so
    // spreading it reads cf no more than spreading the request does.
    const accessor = { ...receiverSensitive };
    for (const descriptor of [writable, accessor]) {
      const hidden = createTrackedAppRouteRequest(
        Object.defineProperty(new Request(url), "cf", descriptor),
        {
          requestMode: "error",
          staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
        },
      ).request;
      Object.defineProperty(hidden, "cf", { enumerable: false });
      const clone = hidden.clone();
      expect(Object.getOwnPropertyDescriptor(clone, "cf")?.enumerable).toBe(false);
      expect(() => Object.entries(hidden)).not.toThrow();
      expect(() => Object.entries(clone)).not.toThrow();
    }

    // A cf the handler defines on a request that had none is its own data, so
    // neither the request nor its clone applies the policy to it.
    for (const requestMode of ["auto", "force-static", "error"] as const) {
      const accesses: string[] = [];
      const request: CfRequest = createTrackedAppRouteRequest(new Request(url), {
        requestMode,
        staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
        onDynamicAccess(access) {
          accesses.push(access);
        },
      }).request;
      request.cf = { country: "NZ" };
      expect(request.cf, requestMode).toEqual({ country: "NZ" });
      expect(Reflect.get(request.clone(), "cf"), requestMode).toEqual({ country: "NZ" });
      expect(accesses, requestMode).toEqual([]);
    }
  });

  it("keeps a non-configurable request.cf for force-dynamic route handlers", () => {
    const metadata = { country: "AU" };
    const descriptor = { value: metadata, writable: false, enumerable: true, configurable: false };
    const url = "https://example.com/demo";
    const inputs: [string, () => Request, boolean][] = [
      ["a NextRequest", () => new NextRequest(url), true],
      ["a non-extensible NextRequest", () => new NextRequest(url), true],
      ["a plain Request", () => new Request(url), false],
    ];

    for (const [name, createInput, isReused] of inputs) {
      const input = Object.defineProperty(createInput(), "cf", descriptor);
      if (name.startsWith("a non-extensible")) Object.preventExtensions(input);
      const accesses: string[] = [];
      const tracked = createTrackedAppRouteRequest(input, {
        requestMode: "force-dynamic",
        onDynamicAccess(access) {
          accesses.push(access);
        },
      });

      // Next.js hands force-dynamic handlers the request unchanged.
      if (isReused) expect(tracked.request, name).toBe(input);
      expect(tracked.request, name).toBeInstanceOf(NextRequest);
      expect(Object.getOwnPropertyDescriptor(tracked.request, "cf"), name).toEqual(descriptor);
      expect(Reflect.get(tracked.request, "cf"), name).toBe(metadata);
      expect(tracked.request.geo?.country, name).toBe("AU");
      expect(accesses, name).toEqual([]);
    }
  });

  it("does not read a lazy request.cf accessor until userland accesses it", () => {
    const request = new Request("https://example.com/demo");
    let reads = 0;
    Object.defineProperty(request, "cf", {
      configurable: true,
      enumerable: true,
      get() {
        reads += 1;
        return { country: "AU" };
      },
    });
    const accesses: string[] = [];
    const tracked = createTrackedAppRouteRequest(request, {
      onDynamicAccess(access) {
        accesses.push(access);
      },
    });

    expect(reads).toBe(0);
    expect(Reflect.get(tracked.request, "cf")).toEqual({ country: "AU" });
    expect(reads).toBe(1);
    expect(accesses).toEqual(["request.cf"]);
  });

  it("preserves Workers cf metadata when cloning tracked requests", () => {
    const request = new Request("https://example.com/demo");
    const cf = { country: "AU" };
    Object.defineProperty(request, "cf", { value: cf, enumerable: true });
    const accesses: string[] = [];
    const tracked = createTrackedAppRouteRequest(request, {
      onDynamicAccess(access) {
        accesses.push(access);
      },
    });

    const cloned = tracked.request.clone();

    expect(Reflect.get(cloned, "cf")).toBe(cf);
    expect(tracked.didAccessDynamicRequest()).toBe(true);
    expect(accesses).toEqual(["request.cf"]);
  });

  it("applies request.cf policy to reflective access", () => {
    const createRequest = (withCf: boolean) => {
      const request = new Request("https://example.com/demo");
      if (withCf) {
        Object.defineProperty(request, "cf", {
          value: { country: "AU" },
          enumerable: true,
          configurable: true,
        });
      }
      return request;
    };
    const reads = [
      (request: NextRequest) => "cf" in request,
      (request: NextRequest) => Object.hasOwn(request, "cf"),
      (request: NextRequest) => request.hasOwnProperty("cf"),
      (request: NextRequest) => request.propertyIsEnumerable("cf"),
      (request: NextRequest) => Object.getOwnPropertyDescriptor(request, "cf") !== undefined,
    ];

    for (const withCf of [false, true]) {
      for (const [index, read] of reads.entries()) {
        // In every mode, the handler gets the request itself. cf stays where
        // NextRequest puts it: Workers metadata is an own property (an
        // accessor that applies the request's policy), and a request without
        // it reads cf from its prototype. Checking for cf reads nothing;
        // reading its value is tracked, stubbed or rejected (see above).
        for (const requestMode of ["auto", "force-static", "error"] as const) {
          const tracked = createTrackedAppRouteRequest(createRequest(withCf), {
            requestMode,
            staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
          });
          expect(read(tracked.request)).toBe(index === 0 || withCf);
          expect(tracked.didAccessDynamicRequest()).toBe(false);
        }
      }
    }

    for (const requestMode of ["auto", "force-static", "error"] as const) {
      const create = (withCf: boolean) =>
        createTrackedAppRouteRequest(createRequest(withCf), {
          requestMode,
          staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
        });
      const withoutCf = create(false);
      expect(Object.keys(withoutCf.request)).not.toContain("cf");
      expect(Object.fromEntries(Object.entries(withoutCf.request))).not.toHaveProperty("cf");
      expect(withoutCf.didAccessDynamicRequest()).toBe(false);

      // Workers metadata keeps its enumerability, so reading the request's
      // entries reads cf, through the request's policy.
      const withCf = create(true);
      expect(Object.keys(withCf.request)).toContain("cf");
      expect(withCf.didAccessDynamicRequest()).toBe(false);
      if (requestMode === "error") {
        expect(() => Object.entries(withCf.request)).toThrow("dynamic access: request.cf");
      } else {
        expect(Object.fromEntries(Object.entries(withCf.request)).cf).toEqual(
          requestMode === "auto" ? { country: "AU" } : undefined,
        );
        expect(withCf.didAccessDynamicRequest()).toBe(requestMode === "auto");
      }
    }
  });

  it("keeps Object helpers inside the tracked request proxy", () => {
    const request = new Request("https://example.com/demo");
    const cf = { country: "AU" };
    Object.defineProperty(request, "cf", { value: cf, configurable: true });
    const tracked = createTrackedAppRouteRequest(request);

    expect(tracked.request.valueOf()).toBe(tracked.request);
    expect(Reflect.get(tracked.request.valueOf(), "cf")).toBe(cf);
    expect(tracked.didAccessDynamicRequest()).toBe(true);
  });

  it("keeps request.cf deletion and redefinition coherent", () => {
    const request = new Request("https://example.com/demo");
    Object.defineProperty(request, "cf", {
      value: { country: "AU" },
      enumerable: true,
      configurable: true,
    });
    const tracked = createTrackedAppRouteRequest(request);

    expect(Reflect.deleteProperty(tracked.request, "cf")).toBe(true);
    expect(Reflect.get(tracked.request, "cf")).toBeUndefined();

    const replacement = { country: "GB" };
    Object.defineProperty(tracked.request, "cf", {
      value: replacement,
      enumerable: true,
      configurable: true,
    });
    expect(Reflect.get(tracked.request, "cf")).toBe(replacement);
    expect(Reflect.get(tracked.request.valueOf(), "cf")).toBe(replacement);

    Object.defineProperty(tracked.request, "cf", {
      configurable: true,
      get() {
        return this;
      },
    });
    expect(Reflect.get(tracked.request, "cf")).toBe(tracked.request);
  });

  it("keeps request extensions on the tracked proxy receiver", () => {
    const createRequest = () => {
      const request = new Request("https://example.com/demo");
      Object.defineProperty(request, "cf", {
        value: { country: "AU" },
        configurable: true,
      });
      return request;
    };
    const extend = (request: NextRequest) => {
      const extended = request as NextRequest & { raw: NextRequest; unwrap(): NextRequest };
      Object.defineProperties(extended, {
        raw: {
          configurable: true,
          get() {
            return this;
          },
        },
        unwrap: {
          configurable: true,
          value() {
            return this;
          },
        },
      });
      return extended;
    };

    const tracked = createTrackedAppRouteRequest(createRequest());
    const extended = extend(tracked.request);
    expect(extended.raw).toBe(tracked.request);
    expect(extended.unwrap()).toBe(tracked.request);
    expect(Reflect.get(extended.unwrap(), "cf")).toEqual({ country: "AU" });
    expect(tracked.didAccessDynamicRequest()).toBe(true);

    const forceStatic = extend(
      createTrackedAppRouteRequest(createRequest(), { requestMode: "force-static" }).request,
    );
    expect(Reflect.get(forceStatic.unwrap(), "cf")).toBeUndefined();

    const dynamicError = extend(
      createTrackedAppRouteRequest(createRequest(), {
        requestMode: "error",
        staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
      }).request,
    );
    expect(() => Reflect.get(dynamicError.raw, "cf")).toThrow("dynamic access: request.cf");
  });

  it("keeps pre-wrap Request prototype shadows on the tracked receiver", () => {
    const originalMethod = Object.getOwnPropertyDescriptor(Request.prototype, "method");
    Object.defineProperty(Request.prototype, "method", {
      configurable: true,
      get() {
        return this;
      },
    });
    const createRequest = () => {
      const request = new Request("https://example.com/demo");
      Object.defineProperty(request, "cf", {
        value: { country: "AU" },
        configurable: true,
      });
      return request;
    };

    try {
      const tracked = createTrackedAppRouteRequest(createRequest());
      expect(Reflect.get(tracked.request, "method")).toBe(tracked.request);
      expect(
        Reflect.get(Reflect.get(tracked.request, "method") as unknown as object, "cf"),
      ).toEqual({
        country: "AU",
      });
      expect(tracked.didAccessDynamicRequest()).toBe(true);

      const forceStatic = createTrackedAppRouteRequest(createRequest(), {
        requestMode: "force-static",
      });
      expect(
        Reflect.get(Reflect.get(forceStatic.request, "method") as unknown as object, "cf"),
      ).toBeUndefined();

      const dynamicError = createTrackedAppRouteRequest(createRequest(), {
        requestMode: "error",
        staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
      });
      expect(() =>
        Reflect.get(Reflect.get(dynamicError.request, "method") as unknown as object, "cf"),
      ).toThrow("dynamic access: request.cf");
    } finally {
      if (originalMethod) Object.defineProperty(Request.prototype, "method", originalMethod);
    }
  });

  it("keeps delegating wrappers around Request accessors brand-safe", () => {
    const originalMethod = Object.getOwnPropertyDescriptor(Request.prototype, "method");
    Object.defineProperty(Request.prototype, "method", {
      configurable: true,
      get(this: Request) {
        return originalMethod?.get?.call(this);
      },
    });

    try {
      const request = new Request("https://example.com/demo");
      Object.defineProperty(request, "cf", {
        value: { country: "AU" },
        configurable: true,
      });
      const tracked = createTrackedAppRouteRequest(request);

      // The wrapper runs on the tracked request itself, so only what it reads
      // through it is tracked, and the method is not request data.
      expect(tracked.request.method).toBe("GET");
      expect(tracked.didAccessDynamicRequest()).toBe(false);
    } finally {
      if (originalMethod) Object.defineProperty(Request.prototype, "method", originalMethod);
    }
  });

  it("keeps the force-static target policy-safe for branded accessor wrappers", () => {
    const originalMethod = Object.getOwnPropertyDescriptor(Request.prototype, "method");
    Object.defineProperty(Request.prototype, "method", {
      configurable: true,
      get(this: Request) {
        return `${this.url}|${this.headers.get("x-secret") ?? ""}`;
      },
    });

    try {
      for (const withCf of [false, true]) {
        const request = new Request("https://example.com/demo", {
          headers: { "x-secret": "should-not-leak" },
        });
        if (withCf) {
          Object.defineProperty(request, "cf", {
            value: { country: "AU" },
            configurable: true,
          });
        }
        const tracked = createTrackedAppRouteRequest(request, {
          requestMode: "force-static",
        });

        expect(tracked.request.method).toBe("http://localhost:3000/demo|");
        expect(tracked.didAccessDynamicRequest()).toBe(false);
      }
    } finally {
      if (originalMethod) Object.defineProperty(Request.prototype, "method", originalMethod);
    }
  });

  it("keeps pre-wrap wrappers around dynamic Request methods brand-safe", async () => {
    const originalText = Object.getOwnPropertyDescriptor(Request.prototype, "text");
    const text = originalText?.value as (this: Request) => Promise<string>;
    Object.defineProperty(Request.prototype, "text", {
      configurable: true,
      value(this: Request) {
        return text.call(this);
      },
    });

    try {
      const tracked = createTrackedAppRouteRequest(
        new Request("https://example.com/demo", { method: "POST", body: "payload" }),
      );
      await expect(tracked.request.text()).resolves.toBe("payload");
      expect(tracked.didAccessDynamicRequest()).toBe(true);
    } finally {
      if (originalText) Object.defineProperty(Request.prototype, "text", originalText);
    }
  });

  it("tracks Request.bytes wrappers with a branded receiver", async () => {
    const originalBytes = Object.getOwnPropertyDescriptor(Request.prototype, "bytes");
    const bytes = originalBytes?.value as (this: Request) => Promise<Uint8Array>;
    Object.defineProperty(Request.prototype, "bytes", {
      configurable: true,
      value(this: Request) {
        return bytes.call(this);
      },
    });

    try {
      const tracked = createTrackedAppRouteRequest(
        new Request("https://example.com/demo", { method: "POST", body: "payload" }),
      );
      await expect(tracked.request.bytes()).resolves.toEqual(new TextEncoder().encode("payload"));
      expect(tracked.didAccessDynamicRequest()).toBe(true);
    } finally {
      if (originalBytes) Object.defineProperty(Request.prototype, "bytes", originalBytes);
    }
  });

  it("exposes request.cf through a tracking getter", () => {
    const request = new Request("https://example.com/demo");
    const cf = { country: "AU" };
    Object.defineProperty(request, "cf", {
      value: cf,
      enumerable: true,
      configurable: true,
    });
    const tracked = createTrackedAppRouteRequest(request);

    // cf stays the request's own property, as NextRequest puts it, with the
    // same enumerability, behind a getter that applies the request's policy.
    const descriptor = Object.getOwnPropertyDescriptor(tracked.request, "cf");
    expect(descriptor).toMatchObject({ configurable: true, enumerable: true });
    expect(descriptor && "value" in descriptor).toBe(false);
    expect(tracked.didAccessDynamicRequest()).toBe(false);
    expect(descriptor?.get?.call(tracked.request)).toBe(cf);
    expect(tracked.didAccessDynamicRequest()).toBe(true);
  });

  it("reads cf as a plain request does once its own cf is deleted", () => {
    const withCf = () => {
      const request = new Request("https://example.com/demo", {
        headers: { "cf-connecting-ip": "203.0.113.7" },
      });
      Object.defineProperty(request, "cf", {
        value: { country: "AU" },
        enumerable: true,
        configurable: true,
      });
      return request;
    };
    const plain = new NextRequest(withCf());
    const tracked = createTrackedAppRouteRequest(withCf());
    expect(Reflect.get(tracked.request, "cf")).toEqual(Reflect.get(plain, "cf"));
    expect(tracked.request.ip).toBe("203.0.113.7");
    expect(tracked.request.ip).toBe(plain.ip);

    for (const request of [plain, tracked.request]) {
      expect(Reflect.deleteProperty(request, "cf")).toBe(true);
    }
    expect(Reflect.get(plain, "cf")).toBeUndefined();
    expect(Reflect.get(tracked.request, "cf")).toBeUndefined();
    expect(tracked.request.ip).toBe(plain.ip);
    expect(tracked.didAccessDynamicRequest()).toBe(true);

    // In error mode, reading the deleted cf is still a cf read.
    const dynamicError = createTrackedAppRouteRequest(withCf(), {
      requestMode: "error",
      staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
    });
    expect(Reflect.deleteProperty(dynamicError.request, "cf")).toBe(true);
    expect(() => Reflect.get(dynamicError.request, "cf")).toThrow("dynamic access: request.cf");
  });

  it("keeps Workers metadata out of a partial request.cf definition for dynamic error", () => {
    const request = new Request("https://example.com/demo");
    Object.defineProperty(request, "cf", {
      value: { country: "AU" },
      enumerable: true,
      configurable: true,
    });
    const dynamicError = createTrackedAppRouteRequest(request, {
      requestMode: "error",
      staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
    });

    expect(() => Reflect.get(dynamicError.request, "cf")).toThrow("dynamic access: request.cf");
    // The request's own cf is an accessor, so a partial definition turns it
    // into a data property without carrying over the metadata.
    Object.defineProperty(dynamicError.request, "cf", { writable: true });
    expect(Object.getOwnPropertyDescriptor(dynamicError.request, "cf")).toEqual({
      configurable: true,
      enumerable: true,
      value: undefined,
      writable: true,
    });
  });

  it("normalizes non-configurable request.cf before force-static tracking", () => {
    const request = new NextRequest("https://example.com/demo");
    Object.defineProperty(request, "cf", {
      value: { country: "AU" },
      enumerable: true,
      configurable: false,
    });

    const tracked = createTrackedAppRouteRequest(request, { requestMode: "force-static" });

    // The force-static request is rebuilt, and its own cf getter reads nothing.
    expect(Reflect.get(tracked.request, "cf")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(tracked.request, "cf")?.get?.()).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(tracked.request, "cf")).not.toHaveProperty("value");
  });

  it("keeps force-static request.cf hidden after integrity operations", () => {
    for (const lock of [Object.preventExtensions, Object.seal, Object.freeze]) {
      const request = new Request("https://example.com/demo");
      Object.defineProperty(request, "cf", {
        value: { country: "AU" },
        enumerable: true,
        configurable: true,
      });
      const tracked = createTrackedAppRouteRequest(request, { requestMode: "force-static" });

      expect(() => lock(tracked.request)).not.toThrow();
      // The rebuilt request's own cf getter reads nothing, locked or not.
      expect(Reflect.get(tracked.request, "cf")).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(tracked.request, "cf")?.get?.()).toBeUndefined();
      expect(Object.getOwnPropertyDescriptor(tracked.request, "cf")).not.toHaveProperty("value");
    }
  });

  it("tracks dynamic nextUrl fields but not pathname", () => {
    const accesses: string[] = [];
    const tracked = createTrackedAppRouteRequest(
      new Request("https://example.com/base/fr/demo?ping=from-next-url"),
      {
        basePath: "/base",
        i18n: { locales: ["en", "fr"], defaultLocale: "en" },
        onDynamicAccess(access) {
          accesses.push(access);
        },
      },
    );

    expect(tracked.request.nextUrl.pathname).toBe("/demo");
    expect(tracked.request.nextUrl.locale).toBe("fr");
    expect(tracked.didAccessDynamicRequest()).toBe(false);

    expect(tracked.request.nextUrl.searchParams.get("ping")).toBe("from-next-url");
    expect(tracked.request.nextUrl.href).toBe(
      "https://example.com/base/fr/demo?ping=from-next-url",
    );
    expect(accesses).toEqual(["nextUrl.searchParams", "nextUrl.href"]);
    expect(tracked.didAccessDynamicRequest()).toBe(true);
  });

  it("tracks every host-derived nextUrl field", () => {
    for (const prop of ["protocol", "username", "password", "host", "hostname", "port"] as const) {
      const accesses: string[] = [];
      const tracked = createTrackedAppRouteRequest(
        new Request("https://tenant-a.example.com:8443/demo"),
        {
          onDynamicAccess(access) {
            accesses.push(access);
          },
        },
      );

      void tracked.request.nextUrl[prop];
      expect(accesses).toEqual([`nextUrl.${prop}`]);
      expect(tracked.didAccessDynamicRequest()).toBe(true);

      const clonedAccesses: string[] = [];
      const cloned = createTrackedAppRouteRequest(
        new Request("https://tenant-a.example.com/demo"),
        {
          onDynamicAccess(access) {
            clonedAccesses.push(access);
          },
        },
      );
      void cloned.request.nextUrl.clone()[prop];
      expect(clonedAccesses).toEqual([`nextUrl.${prop}`]);
    }
  });

  it("tracks domain-selected locale fields only when i18n domains are configured", () => {
    const withoutDomains = createTrackedAppRouteRequest(new Request("https://example.fr/demo"), {
      i18n: { locales: ["en", "fr"], defaultLocale: "en" },
    });
    expect(withoutDomains.request.nextUrl.locale).toBe("en");
    expect(withoutDomains.request.nextUrl.defaultLocale).toBe("en");
    expect(withoutDomains.didAccessDynamicRequest()).toBe(false);

    for (const prop of ["locale", "defaultLocale", "domainLocale"] as const) {
      const accesses: string[] = [];
      const tracked = createTrackedAppRouteRequest(new Request("https://example.fr/demo"), {
        i18n: {
          locales: ["en", "fr"],
          defaultLocale: "en",
          domains: [{ domain: "example.fr", defaultLocale: "fr" }],
        },
        onDynamicAccess(access) {
          accesses.push(access);
        },
      });

      void tracked.request.nextUrl[prop];
      expect(accesses).toEqual([`nextUrl.${prop}`]);
    }
  });

  it("answers host-derived nextUrl fields with Next.js build values for dynamic error", () => {
    const tracked = createTrackedAppRouteRequest(
      new Request("https://tenant-a.example.fr:8443/base/demo?secret=1"),
      {
        basePath: "/base",
        i18n: {
          locales: ["en", "fr"],
          defaultLocale: "en",
          domains: [{ domain: "tenant-a.example.fr", defaultLocale: "fr" }],
        },
        requestMode: "error",
      },
    );

    for (const nextUrl of [tracked.request.nextUrl, tracked.request.nextUrl.clone()]) {
      expect(nextUrl.protocol).toBe("http:");
      expect(nextUrl.host).toBe("localhost:3000");
      expect(nextUrl.hostname).toBe("localhost");
      expect(nextUrl.port).toBe("3000");
      expect(nextUrl.username).toBe("");
      expect(nextUrl.password).toBe("");
      expect(nextUrl.locale).toBe("en");
      expect(nextUrl.defaultLocale).toBe("en");
      expect(nextUrl.domainLocale).toBeUndefined();
      expect(nextUrl.pathname).toBe("/demo");
      expect(nextUrl.basePath).toBe("/base");
      expect(() => nextUrl.origin).toThrow("used nextUrl.origin");
    }
  });

  it("keeps host-derived nextUrl fields at the static host for force-static", () => {
    const tracked = createTrackedAppRouteRequest(
      new Request("https://tenant-a.example.com:8443/demo"),
      { requestMode: "force-static" },
    );

    expect(tracked.request.nextUrl.hostname).toBe("localhost");
    expect(tracked.request.nextUrl.host).toBe("localhost:3000");
    expect(tracked.request.nextUrl.origin).toBe("http://localhost:3000");
    expect(tracked.didAccessDynamicRequest()).toBe(false);
  });

  it("tracks body-reading request methods without breaking Request internals", async () => {
    const accesses: string[] = [];
    const tracked = createTrackedAppRouteRequest(
      new Request("https://example.com/demo", {
        method: "POST",
        body: JSON.stringify({ ok: true }),
        headers: { "content-type": "application/json" },
      }),
      {
        onDynamicAccess(access) {
          accesses.push(access);
        },
      },
    );

    expect(tracked.request instanceof Request).toBe(true);
    expect(tracked.request.method).toBe("POST");
    expect(tracked.request.clone().headers.get("content-type")).toBe("application/json");
    await expect(tracked.request.json()).resolves.toEqual({ ok: true });
    expect(accesses).toEqual(["request.headers", "request.json"]);
  });

  it("hands auto and force-dynamic route handlers a request that new Request() can re-wrap", async () => {
    const { inspect, types } = await import("node:util");
    for (const requestMode of ["auto", "force-dynamic"] as const) {
      const accesses: string[] = [];
      const createTracked = () =>
        createTrackedAppRouteRequest(
          new Request("https://example.com/demo?x=1", { method: "POST", body: "payload" }),
          {
            requestMode,
            onDynamicAccess(access) {
              accesses.push(access);
            },
          },
        );

      const tracked = createTracked();
      expect(types.isProxy(tracked.request)).toBe(false);
      expect(tracked.request).toBeInstanceOf(NextRequest);
      expect(tracked.request.constructor).toBe(NextRequest);
      // No own properties added, as on an untracked NextRequest.
      for (const key of ["headers", "url", "text", "nextUrl", "clone"]) {
        expect(Object.hasOwn(tracked.request, key)).toBe(false);
      }
      // What fetch-router libraries (oRPC's BodyLimitPlugin, Hono adapters) do.
      const rewrapped = new Request(tracked.request, {
        body: tracked.request.body,
        duplex: "half",
      } as RequestInit);
      expect(rewrapped.url).toBe("https://example.com/demo?x=1");
      expect(rewrapped.method).toBe("POST");
      await expect(rewrapped.text()).resolves.toBe("payload");
      // Next.js hands force-dynamic handlers the request untracked.
      expect(accesses).toEqual(requestMode === "auto" ? ["request.body"] : []);

      const clone = createTracked().request.clone();
      expect(types.isProxy(clone)).toBe(false);
      await expect(new Request(clone).text()).resolves.toBe("payload");

      const nextRequest = new NextRequest(createTracked().request);
      expect(nextRequest.nextUrl.searchParams.get("x")).toBe("1");

      // Node's console.log() unwrapped the Proxy, so logging is not a read.
      const logged = createTracked();
      expect(inspect(logged.request)).toContain("https://example.com/demo?x=1");
      expect(logged.didAccessDynamicRequest()).toBe(false);

      // Assigning a method creates an own enumerable data property, as on a
      // plain request; a getter-only property still rejects assignment.
      const patched = createTracked();
      const text = async () => "patched";
      patched.request.text = text;
      expect(Object.getOwnPropertyDescriptor(patched.request, "text")).toEqual({
        configurable: true,
        enumerable: true,
        value: text,
        writable: true,
      });
      await expect(patched.request.text()).resolves.toBe("patched");
      expect(() => {
        (patched.request as { headers: unknown }).headers = new Headers();
      }).toThrow(TypeError);
    }
  });

  it("hands force-static and error route handlers a request that new Request() can re-wrap", async () => {
    const { types } = await import("node:util");
    const create = (requestMode: "force-static" | "error") =>
      createTrackedAppRouteRequest(
        new Request("https://example.com/demo?x=1", {
          method: "POST",
          headers: { "x-test": "header" },
          body: "payload",
        }),
        {
          requestMode,
          staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
        },
      );

    // force-static substitutes its reads of request data, and the request is
    // rebuilt without request data, so a copy of it has none either.
    const forceStatic = create("force-static");
    expect(types.isProxy(forceStatic.request)).toBe(false);
    expect(forceStatic.request.constructor).toBe(NextRequest);
    expect(forceStatic.request.headers.get("x-test")).toBeNull();
    expect(forceStatic.request.nextUrl.search).toBe("");
    const copy = new Request(forceStatic.request);
    expect(copy.url).toBe("http://localhost:3000/demo");
    expect(copy.method).toBe("POST");
    expect(copy.headers.get("x-test")).toBeNull();
    await expect(copy.text()).resolves.toBe("");
    expect(forceStatic.didAccessDynamicRequest()).toBe(false);
    const forceStaticClone = create("force-static").request.clone();
    expect(types.isProxy(forceStaticClone)).toBe(false);
    expect(forceStaticClone.headers.get("x-test")).toBeNull();
    expect(new Request(forceStaticClone).method).toBe("POST");
    expect(new NextRequest(create("force-static").request).nextUrl.search).toBe("");

    // error rejects its reads of request data, but not the reads a copy makes
    // of the request's internal state, as in vercel/next.js#101334.
    const dynamicError = create("error");
    expect(types.isProxy(dynamicError.request)).toBe(false);
    expect(dynamicError.request.constructor).toBe(NextRequest);
    expect(() => dynamicError.request.headers).toThrow("dynamic access: request.headers");
    const errorCopy = new Request(dynamicError.request);
    expect(errorCopy.url).toBe("https://example.com/demo?x=1");
    expect(errorCopy.headers.get("x-test")).toBe("header");
    await expect(errorCopy.text()).resolves.toBe("payload");
    const errorClone = create("error").request.clone();
    expect(types.isProxy(errorClone)).toBe(false);
    expect(() => errorClone.headers).toThrow("dynamic access: request.headers");
    await expect(new Request(errorClone).text()).resolves.toBe("payload");
    // NextRequest's constructor reads request.url, as Next.js's does.
    expect(() => new NextRequest(create("error").request)).toThrow("dynamic access: request.url");
  });

  it("rejects an assignment a non-extensible request rejects, as a plain request does", () => {
    const plain = Object.preventExtensions(new NextRequest("https://example.com/demo"));
    const tracked = createTrackedAppRouteRequest(new Request("https://example.com/demo"));
    Object.preventExtensions(tracked.request);
    const clone = () => tracked.request;
    for (const request of [plain, tracked.request]) {
      expect(() => {
        request.clone = clone;
      }).toThrow(TypeError);
      expect(Reflect.set(request, "headers", new Headers())).toBe(false);
      expect(Object.hasOwn(request, "clone")).toBe(false);
    }
  });

  it("reports assignments through Reflect.set as a plain request does", () => {
    const plain = new NextRequest("https://example.com/demo");
    const tracked = createTrackedAppRouteRequest(new Request("https://example.com/demo"));
    const clone = () => tracked.request;
    for (const request of [plain, tracked.request]) {
      expect(Reflect.set(request, "headers", new Headers())).toBe(false);
      expect(Reflect.set(request, "clone", clone)).toBe(true);
      expect(Object.getOwnPropertyDescriptor(request, "clone")).toEqual({
        value: clone,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
  });

  it("follows a Request property whose setter is added or removed later", () => {
    const nativeHeaders = Object.getOwnPropertyDescriptor(Request.prototype, "headers")!;
    expect(Reflect.get(nativeHeaders, "set")).toBeUndefined();
    const assigned = new WeakMap<object, unknown>();
    const replacement = new Headers();
    try {
      // A tracked request made while headers is getter-only caches the
      // intercepting prototype without a setter.
      expect(
        Reflect.set(
          createTrackedAppRouteRequest(new Request("https://example.com")).request,
          "headers",
          replacement,
        ),
      ).toBe(false);
      Object.defineProperty(Request.prototype, "headers", {
        ...nativeHeaders,
        set(this: object, value: unknown) {
          assigned.set(this, value);
        },
      });
      const plain = new NextRequest("https://example.com");
      const tracked = createTrackedAppRouteRequest(new Request("https://example.com")).request;
      for (const request of [plain, tracked]) {
        expect(Reflect.set(request, "headers", replacement)).toBe(true);
        expect(assigned.get(request)).toBe(replacement);
      }

      // Removing the setter again makes the assignment fail again.
      Object.defineProperty(Request.prototype, "headers", nativeHeaders);
      const readOnly = createTrackedAppRouteRequest(new Request("https://example.com")).request;
      expect(Reflect.set(readOnly, "headers", replacement)).toBe(false);
      expect(assigned.has(readOnly)).toBe(false);
    } finally {
      Object.defineProperty(Request.prototype, "headers", nativeHeaders);
    }
  });

  it("rejects assignments to a non-writable Request method or a setter-less accessor", () => {
    const nativeText = Object.getOwnPropertyDescriptor(Request.prototype, "text")!;
    const nativeJson = Object.getOwnPropertyDescriptor(Request.prototype, "json")!;
    const replacement = async () => "replaced";
    try {
      Object.defineProperty(Request.prototype, "text", { ...nativeText, writable: false });
      Object.defineProperty(Request.prototype, "json", {
        configurable: true,
        enumerable: nativeJson.enumerable,
        get: undefined,
        set: undefined,
      });
      const plain = new NextRequest("https://example.com");
      const tracked = createTrackedAppRouteRequest(new Request("https://example.com")).request;
      for (const request of [plain, tracked]) {
        expect(Reflect.set(request, "text", replacement)).toBe(false);
        expect(Reflect.set(request, "json", replacement)).toBe(false);
        expect(Object.hasOwn(request, "text")).toBe(false);
        expect(Object.hasOwn(request, "json")).toBe(false);
      }
    } finally {
      Object.defineProperty(Request.prototype, "text", nativeText);
      Object.defineProperty(Request.prototype, "json", nativeJson);
    }
  });

  it("keeps the integrity level of a NextRequest input it rebuilds", () => {
    const url = "https://example.com/demo";
    const levels: [string, (request: NextRequest) => unknown][] = [
      ["non-extensible", (request) => Object.preventExtensions(request)],
      ["sealed", (request) => Object.seal(request)],
      ["frozen", (request) => Object.freeze(request)],
    ];
    for (const [name, apply] of levels) {
      for (const withCf of [false, true]) {
        const input = new NextRequest(url);
        if (withCf) {
          Object.defineProperty(input, "cf", {
            value: { country: "AU" },
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
        apply(input);
        const tracked = createTrackedAppRouteRequest(input).request;
        const label = `${name}${withCf ? " with cf" : ""}`;
        expect(tracked, label).not.toBe(input);
        expect(Reflect.isExtensible(tracked), label).toBe(false);
        expect(Object.isSealed(tracked), label).toBe(Object.isSealed(input));
        expect(Object.isFrozen(tracked), label).toBe(Object.isFrozen(input));
        expect(Reflect.set(tracked, "extra", 1), label).toBe(false);
        expect(Object.hasOwn(tracked, "extra"), label).toBe(false);
        expect(tracked.nextUrl.pathname, label).toBe("/demo");
        expect(new Request(tracked).url, label).toBe(url);
        if (withCf) expect(Reflect.get(tracked, "cf"), label).toEqual({ country: "AU" });
      }
    }
  });

  it("keeps each mode's policy for a request reader the runtime lacks at first", () => {
    // Node 22.0's Request has no bytes(). A NextRequest subclass gets an
    // intercepting prototype of its own, created while bytes() is missing.
    class RuntimeRequest extends NextRequest {}
    const nativeBytes = Object.getOwnPropertyDescriptor(Request.prototype, "bytes");
    expect(nativeBytes).toBeDefined();
    const create = (requestMode: "auto" | "error" | "force-static") =>
      createTrackedAppRouteRequest(new RuntimeRequest("https://example.com/demo"), {
        requestMode,
        staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
      });
    try {
      Reflect.deleteProperty(Request.prototype, "bytes");
      // The reader stays absent, as on a plain request, so feature detection
      // still works. Reading it reads no request data. (force-static rebuilds
      // the request as a NextRequest, whose prototype exists already.)
      const plain = new RuntimeRequest("https://example.com/demo");
      expect("bytes" in plain).toBe(false);
      for (const requestMode of ["auto", "error"] as const) {
        const tracked = create(requestMode);
        expect("bytes" in tracked.request).toBe(false);
        expect(Reflect.get(tracked.request, "bytes")).toBeUndefined();
      }

      // A polyfill installed later is read through each mode's policy.
      Object.defineProperty(Request.prototype, "bytes", nativeBytes!);
      const polyfilled = create("auto");
      expect("bytes" in polyfilled.request).toBe(true);
      expect(polyfilled.didAccessDynamicRequest()).toBe(false);
      expect(typeof Reflect.get(polyfilled.request, "bytes")).toBe("function");
      expect(polyfilled.didAccessDynamicRequest()).toBe(true);
      expect(() => Reflect.get(create("error").request, "bytes")).toThrow(
        "dynamic access: request.bytes",
      );
      expect(Reflect.get(create("force-static").request, "bytes")).not.toBe(nativeBytes!.value);

      // A reader removed again later is absent again, and reading it is no
      // request read.
      Reflect.deleteProperty(Request.prototype, "bytes");
      expect("bytes" in plain).toBe(false);
      const removed = create("auto");
      expect("bytes" in removed.request).toBe(false);
      expect(Reflect.get(removed.request, "bytes")).toBeUndefined();
      expect(removed.didAccessDynamicRequest()).toBe(false);
      expect(Reflect.get(create("error").request, "bytes")).toBeUndefined();
    } finally {
      Object.defineProperty(Request.prototype, "bytes", nativeBytes!);
    }
  });

  it("assigns cf on a request without Workers metadata as on a plain request", async () => {
    const { types } = await import("node:util");
    const replacement = { country: "NZ" };
    // The assignment may reach the request through a Proxy around it, or
    // through an object that inherits from it.
    const receivers: ((request: NextRequest) => object)[] = [
      (request) => request,
      (request) => new Proxy(request, {}),
      (request) => Object.create(request) as object,
    ];
    for (const toReceiver of receivers) {
      const plain = toReceiver(new NextRequest("https://example.com/demo"));
      const tracked = createTrackedAppRouteRequest(new Request("https://example.com/demo"));
      expect(types.isProxy(tracked.request)).toBe(false);
      const trackedReceiver = toReceiver(tracked.request);
      expect(Reflect.set(plain, "cf", replacement)).toBe(true);
      expect(Reflect.set(trackedReceiver, "cf", replacement)).toBe(true);
      expect(Reflect.get(trackedReceiver, "cf")).toBe(replacement);
      expect(Object.getOwnPropertyDescriptor(trackedReceiver, "cf")).toEqual(
        Object.getOwnPropertyDescriptor(plain, "cf"),
      );
    }

    // Workers metadata is the request's own getter, which has no setter.
    const request = new Request("https://example.com/demo");
    Object.defineProperty(request, "cf", { value: { country: "AU" }, configurable: true });
    const withCf = createTrackedAppRouteRequest(request);
    expect(Reflect.set(withCf.request, "cf", replacement)).toBe(false);
  });

  it("reads the request through a transparent Proxy, with the same tracking", () => {
    const plain = new NextRequest("https://example.com/demo?x=1", {
      headers: { cookie: "sid=1" },
    });
    const plainProxy = new Proxy(plain, {});
    expect(plainProxy.url).toBe("https://example.com/demo?x=1");
    expect(plainProxy.nextUrl.search).toBe("?x=1");
    expect(plainProxy.cookies.get("sid")?.value).toBe("1");

    const tracked = createTrackedAppRouteRequest(
      new Request("https://example.com/demo?x=1", { headers: { cookie: "sid=1" } }),
    );
    const trackedProxy = new Proxy(tracked.request, {});
    expect(trackedProxy.nextUrl.pathname).toBe("/demo");
    expect(tracked.didAccessDynamicRequest()).toBe(false);
    expect(trackedProxy.url).toBe("https://example.com/demo?x=1");
    expect(tracked.didAccessDynamicRequest()).toBe(true);
    expect(trackedProxy.cookies.get("sid")?.value).toBe("1");

    const error = createTrackedAppRouteRequest(new Request("https://example.com/demo?x=1"), {
      requestMode: "error",
      staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
    });
    expect(() => new Proxy(error.request, {}).url).toThrow("dynamic access: request.url");
  });

  it("reads intercepted native getters through an object inheriting from the request", () => {
    const tracked = createTrackedAppRouteRequest(
      new Request("https://example.com/demo", { headers: { "x-demo": "1" } }),
    );
    const child = Object.create(tracked.request) as NextRequest;
    expect(tracked.didAccessDynamicRequest()).toBe(false);
    expect(child.headers.get("x-demo")).toBe("1");
    expect(tracked.didAccessDynamicRequest()).toBe(true);

    const error = createTrackedAppRouteRequest(new Request("https://example.com/demo"), {
      requestMode: "error",
      staticGenerationErrorMessage: (expression) => `dynamic access: ${expression}`,
    });
    expect(() => (Object.create(error.request) as NextRequest).headers).toThrow(
      "dynamic access: request.headers",
    );
  });

  it("hands over a real request when the input can't take the intercepting prototype", async () => {
    const { types } = await import("node:util");
    const metadata = { country: "AU" };
    const init = { method: "POST", headers: { "x-test": "header" }, body: "payload" };
    const url = "https://example.com/demo?x=1";
    const withCf = <T extends Request>(request: T, descriptor: PropertyDescriptor): T =>
      Object.defineProperty(request, "cf", { value: metadata, enumerable: true, ...descriptor });
    const inputs: [string, () => Request, boolean][] = [
      [
        "a non-extensible NextRequest",
        () => Object.preventExtensions(withCf(new NextRequest(url, init), { configurable: true })),
        true,
      ],
      [
        "a NextRequest with an own intercepted property",
        () =>
          Object.defineProperty(new NextRequest(url, init), "headers", {
            value: new Headers(),
            configurable: true,
          }),
        false,
      ],
      [
        "a NextRequest with a writable cf",
        () => withCf(new NextRequest(url, init), { writable: true, configurable: true }),
        true,
      ],
      ["a request with a non-configurable cf", () => withCf(new Request(url, init), {}), true],
    ];

    for (const [name, createInput, hasCf] of inputs) {
      const accesses: string[] = [];
      const tracked = createTrackedAppRouteRequest(createInput(), {
        onDynamicAccess(access) {
          accesses.push(access);
        },
      });

      expect(types.isProxy(tracked.request), name).toBe(false);
      expect(tracked.request.constructor, name).toBe(NextRequest);
      // fetch-router libraries re-wrap the request.
      const copy = new Request(tracked.request);
      expect(copy.url, name).toBe(url);
      expect(copy.headers.get("x-test"), name).toBe("header");
      await expect(copy.text(), name).resolves.toBe("payload");
      expect(accesses, name).toEqual([]);

      expect(tracked.request.headers.get("x-test"), name).toBe("header");
      expect(Reflect.get(tracked.request, "cf"), name).toBe(hasCf ? metadata : undefined);
      expect(accesses, name).toEqual(["request.headers", "request.cf"]);
    }
  });

  it("remembers known dynamic app routes for the process lifetime", () => {
    const pattern = "/tests/app-route-handler-runtime/" + Date.now();

    expect(isKnownDynamicAppRoute(pattern)).toBe(false);
    markKnownDynamicAppRoute(pattern);
    expect(isKnownDynamicAppRoute(pattern)).toBe(true);
  });
});
