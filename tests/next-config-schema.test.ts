import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { formatUnrecognizedNextConfigKeysWarning } from "../packages/vinext/src/config/next-config-schema.js";
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_PRODUCTION_BUILD,
} from "../packages/vinext/src/shims/constants.js";

const HEADER = "Invalid next.config.js options detected: ";
const FOOTER = "See more info here: https://nextjs.org/docs/messages/invalid-next-config";

function expectedWarning(lines: string[], configFileName = "next.config.js"): string {
  return [
    HEADER.replace("next.config.js", configFileName),
    ...lines.map((line) => `    ${line}`),
    FOOTER,
  ].join("\n");
}

// Messages and layout ported from Next.js validateConfigSchema
// (packages/next/src/server/config.ts) and processZodErrorMessage
// (packages/next/src/shared/lib/zod.ts), against config-schema.ts.
describe("formatUnrecognizedNextConfigKeysWarning", () => {
  it("names unrecognized top-level keys", () => {
    expect(formatUnrecognizedNextConfigKeysWarning({ badKey: "badValue" }, "next.config.js")).toBe(
      expectedWarning(["Unrecognized key(s) in object: 'badKey'"]),
    );
  });

  it("groups several keys of one object into one issue", () => {
    expect(
      formatUnrecognizedNextConfigKeysWarning(
        { basePath: "/docs", badKey: 1, otherKey: undefined },
        "next.config.js",
      ),
    ).toBe(expectedWarning(["Unrecognized key(s) in object: 'badKey', 'otherKey'"]));
  });

  it("uses the config file's name in the header", () => {
    expect(formatUnrecognizedNextConfigKeysWarning({ badKey: true }, "next.config.ts")).toBe(
      expectedWarning(["Unrecognized key(s) in object: 'badKey'"], "next.config.ts"),
    );
  });

  it("names unrecognized keys in nested strict objects, nested issues first", () => {
    expect(
      formatUnrecognizedNextConfigKeysWarning(
        {
          topTypo: true,
          compiler: { removeConsole: true, styledComponent: true },
          experimental: {
            reactCompilr: true,
            turbopackAdditionalRoots: { shared: { path: "../shared", ignoreMissing: true } },
          },
          i18n: {
            locales: ["en"],
            defaultLocale: "en",
            domains: [{ domain: "example.com", defaultLocale: "en", https: true }],
          },
          turbopack: { resolveAlias: {}, loaders: {} },
          typescript: { ignoreBuildErrors: true, strict: true },
          watchOptions: { pollIntervalMs: 100, poll: true },
          onDemandEntries: { maxInactiveAge: 1, websocketPort: 3001 },
          httpAgentOptions: { keepAlive: true, timeout: 1 },
          deprecated: { looseRouteMatching: true, other: true },
        },
        "next.config.mjs",
      ),
    ).toBe(
      expectedWarning(
        [
          `Unrecognized key(s) in object: 'styledComponent' at "compiler"`,
          `Unrecognized key(s) in object: 'other' at "deprecated"`,
          `Unrecognized key(s) in object: 'ignoreMissing' at "experimental.turbopackAdditionalRoots.shared"`,
          `Unrecognized key(s) in object: 'reactCompilr' at "experimental"`,
          `Unrecognized key(s) in object: 'timeout' at "httpAgentOptions"`,
          `Unrecognized key(s) in object: 'https' at "i18n.domains[0]"`,
          `Unrecognized key(s) in object: 'websocketPort' at "onDemandEntries"`,
          `Unrecognized key(s) in object: 'loaders' at "turbopack"`,
          `Unrecognized key(s) in object: 'strict' at "typescript"`,
          `Unrecognized key(s) in object: 'poll' at "watchOptions"`,
          "Unrecognized key(s) in object: 'topTypo'",
        ],
        "next.config.mjs",
      ),
    );
  });

  it("returns null for a config with only keys the schema accepts", () => {
    expect(
      formatUnrecognizedNextConfigKeysWarning(
        {
          basePath: "/docs",
          pageExtensions: ["tsx", "ts"],
          compress: true,
          env: { ANY_NAME: "value" },
          experimental: { cacheLife: { custom: { revalidate: 1 } }, optimizePackageImports: [] },
          images: { remotePatterns: [{ hostname: "example.com" }] },
          i18n: null,
          turbopack: { rules: { "*.svg": { loaders: ["@svgr/webpack"], as: "*.js" } } },
          sassOptions: { implementation: "sass", anyOption: true },
          webpack: (config: unknown) => config,
        },
        "next.config.js",
      ),
    ).toBeNull();
    expect(formatUnrecognizedNextConfigKeysWarning({}, "next.config.js")).toBeNull();
  });

  it("leaves out the issues Next.js exits the build for instead of warning", () => {
    // normalizeNextConfigZodErrors makes any `images` issue, and unrecognized
    // `experimental` keys naming the removed turbopackPersistentCaching* or
    // dynamicIO options, fatal.
    expect(
      formatUnrecognizedNextConfigKeysWarning(
        {
          images: { unknownImageOption: true },
          experimental: { dynamicIO: true, otherTypo: true },
        },
        "next.config.js",
      ),
    ).toBeNull();
    expect(
      formatUnrecognizedNextConfigKeysWarning(
        { experimental: { turbopackPersistentCaching: true } },
        "next.config.js",
      ),
    ).toBeNull();
    // loadConfig throws for these moved keys before validating the schema,
    // unless they are `undefined`, which zod then reports as unrecognized.
    for (const key of ["turbopackGenerateComponentChunks", "turbopackChunkingHeuristics"]) {
      expect(
        formatUnrecognizedNextConfigKeysWarning(
          { badKey: true, experimental: { [key]: true } },
          "next.config.js",
        ),
      ).toBeNull();
      expect(
        formatUnrecognizedNextConfigKeysWarning(
          { experimental: { [key]: undefined } },
          "next.config.js",
        ),
      ).toBe(expectedWarning([`Unrecognized key(s) in object: '${key}' at "experimental"`]));
    }
  });

  it("checks keys only of values zod parses as objects", () => {
    // zod reports a type issue, not unrecognized keys, for a Date, Map, Set or
    // promise, and checks the keys of class instances.
    const withTypo = <T extends object>(value: T) => Object.assign(value, { typo: true });
    for (const compiler of [
      withTypo(new Date()),
      withTypo(new Map()),
      withTypo(new Set()),
      withTypo(Promise.resolve()),
    ]) {
      expect(formatUnrecognizedNextConfigKeysWarning({ compiler }, "next.config.js")).toBeNull();
    }
    class CompilerOptions {
      typo = true;
    }
    expect(
      formatUnrecognizedNextConfigKeysWarning(
        { compiler: new CompilerOptions() },
        "next.config.js",
      ),
    ).toBe(expectedWarning([`Unrecognized key(s) in object: 'typo' at "compiler"`]));
    expect(formatUnrecognizedNextConfigKeysWarning(withTypo(new Date()), "next.config.js")).toBe(
      null,
    );
  });

  it("checks the config as Next.js's cloneObject copies it", () => {
    // loadConfig validates cloneObject(loadedConfig): a RegExp is recreated
    // without extra properties, and a plain object's non-enumerable data
    // properties are copied by assignment, so zod sees them.
    expect(
      formatUnrecognizedNextConfigKeysWarning(
        { compiler: Object.assign(/x/, { typo: true }) },
        "next.config.js",
      ),
    ).toBeNull();
    const config = { basePath: "/docs" };
    Object.defineProperty(config, "hiddenTypo", { value: true, enumerable: false });
    expect(formatUnrecognizedNextConfigKeysWarning(config, "next.config.js")).toBe(
      expectedWarning(["Unrecognized key(s) in object: 'hiddenTypo'"]),
    );
  });

  it("stays silent when a callable experimental carries a moved key", () => {
    // `userConfig.experimental?.<key>` reads it from any non-nullish value.
    const experimental = Object.assign(() => {}, { turbopackChunkingHeuristics: {} });
    expect(
      formatUnrecognizedNextConfigKeysWarning({ badKey: true, experimental }, "next.config.js"),
    ).toBeNull();
  });

  it("names unrecognized keys of the union option zod takes", () => {
    // ZodUnion keeps the issues of the first dirty option when none is valid,
    // and a strict object with only extra keys is dirty.
    expect(
      formatUnrecognizedNextConfigKeysWarning(
        {
          experimental: {
            imgOptSafeMode: { nextImage: true, typo1: true },
            cssChunking: { type: "strict", requestCost: 1 },
            turbopackGc: { minProgressMs: 1, typo2: true },
            turbopackMinify: { server: true, typo3: true },
          },
          turbopack: {
            rules: {
              "*.svg": {
                loaders: ["@svgr/webpack", { loader: "x", typo4: true }],
                condition: { not: { any: ["browser", { path: /x/, typo5: true }] } },
                typo6: true,
              },
              "*.md": [
                { loader: "md-loader", typo7: true },
                { loaders: ["y"], typo8: true },
              ],
            },
          },
        },
        "next.config.js",
      ),
    ).toBe(
      expectedWarning([
        `Unrecognized key(s) in object: 'typo1' at "experimental.imgOptSafeMode"`,
        `Unrecognized key(s) in object: 'requestCost' at "experimental.cssChunking"`,
        `Unrecognized key(s) in object: 'typo2' at "experimental.turbopackGc"`,
        `Unrecognized key(s) in object: 'typo3' at "experimental.turbopackMinify"`,
        `Unrecognized key(s) in object: 'typo4' at "turbopack.rules.*.svg.loaders[1]"`,
        `Unrecognized key(s) in object: 'typo5' at "turbopack.rules.*.svg.condition.not.any[1]"`,
        `Unrecognized key(s) in object: 'typo6' at "turbopack.rules.*.svg"`,
        `Unrecognized key(s) in object: 'typo7' at "turbopack.rules.*.md[0]"`,
        `Unrecognized key(s) in object: 'typo8' at "turbopack.rules.*.md[1]"`,
      ]),
    );
  });

  it("names the unrecognized keys of every option of a union none of which parses", () => {
    // zod reports `invalid_union`, whose unionErrors normalizeZodErrors
    // flattens in option order: their type issues aren't ported, their
    // unrecognized keys are printed.
    expect(
      formatUnrecognizedNextConfigKeysWarning(
        {
          experimental: {
            imgOptSafeMode: { nextImage: "wrong", typo1: true },
            cssChunking: { type: "nope", typo2: true },
            turbopackGc: "fast",
          },
          turbopack: { rules: { "*.svg": { condition: { path: 1, typo3: true } } } },
        },
        "next.config.js",
      ),
    ).toBe(
      expectedWarning([
        `Unrecognized key(s) in object: 'typo1' at "experimental.imgOptSafeMode"`,
        // One for each of cssChunking's three object options.
        `Unrecognized key(s) in object: 'typo2' at "experimental.cssChunking"`,
        `Unrecognized key(s) in object: 'typo2' at "experimental.cssChunking"`,
        `Unrecognized key(s) in object: 'typo2' at "experimental.cssChunking"`,
        // The `all`, `any` and `not` options don't know `path` either.
        `Unrecognized key(s) in object: 'path', 'typo3' at "turbopack.rules.*.svg.condition"`,
        `Unrecognized key(s) in object: 'path', 'typo3' at "turbopack.rules.*.svg.condition"`,
        `Unrecognized key(s) in object: 'path', 'typo3' at "turbopack.rules.*.svg.condition"`,
        `Unrecognized key(s) in object: 'typo3' at "turbopack.rules.*.svg.condition"`,
      ]),
    );
  });

  it("counts inherited enumerable keys, as zod's for...in does", () => {
    // Next.js's cloneObject keeps a non-plain config object as it is.
    const config = Object.assign(Object.create({ inheritedTypo: true }) as object, {
      basePath: "/docs",
      experimental: {
        turbopackAdditionalRoots: Object.create({ shared: { path: "../shared", extra: true } }),
      },
    });
    expect(formatUnrecognizedNextConfigKeysWarning(config, "next.config.js")).toBe(
      expectedWarning([
        `Unrecognized key(s) in object: 'extra' at "experimental.turbopackAdditionalRoots.shared"`,
        "Unrecognized key(s) in object: 'inheritedTypo'",
      ]),
    );
  });
});

describe("loadNextConfig unrecognized key warning", () => {
  const fixture = (name: string) => path.resolve(import.meta.dirname, "fixtures", name);
  const warned: string[] = [];
  // A fresh module per test, so a warning deduplicated in an earlier test
  // doesn't hide this one.
  let loadNextConfig: typeof import("../packages/vinext/src/config/next-config.js").loadNextConfig;

  beforeEach(async () => {
    vi.resetModules();
    ({ loadNextConfig } = await import("../packages/vinext/src/config/next-config.js"));
    warned.length = 0;
    vi.spyOn(console, "warn").mockImplementation((message: unknown) => {
      warned.push(String(message));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const warnings = () => warned;

  it("warns once per config file and phase, however often the config is loaded", async () => {
    const root = fixture("config-schema-check-invalid");
    await expect(loadNextConfig(root, PHASE_PRODUCTION_BUILD)).resolves.toEqual({
      badKey: "badValue",
    });
    await loadNextConfig(root, PHASE_PRODUCTION_BUILD);

    expect(warnings()).toEqual([expectedWarning(["Unrecognized key(s) in object: 'badKey'"])]);
  });

  it("warns again for another project root or phase with the same typo", async () => {
    // Next.js caches loaded configs by directory and phase, and validates on
    // every cache miss.
    await loadNextConfig(fixture("config-schema-check-invalid"), PHASE_PRODUCTION_BUILD);
    await loadNextConfig(fixture("config-schema-check-invalid-other"), PHASE_PRODUCTION_BUILD);
    await loadNextConfig(fixture("config-schema-check-invalid"), PHASE_DEVELOPMENT_SERVER);

    const warning = expectedWarning(["Unrecognized key(s) in object: 'badKey'"]);
    expect(warnings()).toEqual([warning, warning, warning]);
  });

  it("does not warn for a silent load", async () => {
    await loadNextConfig(fixture("config-schema-check-invalid"), PHASE_PRODUCTION_BUILD, {
      silent: true,
    });

    expect(warnings()).toEqual([]);
  });

  it("does not warn for a function config returning defaultConfig", async () => {
    await loadNextConfig(fixture("config-schema-check-default"), PHASE_PRODUCTION_BUILD);

    expect(warnings()).toEqual([]);
  });
});
