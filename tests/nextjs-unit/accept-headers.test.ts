/**
 * Ported from Next.js: test/unit/accept-headers.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/unit/accept-headers.test.ts
 *
 * Next.js's `acceptLanguage(header, preferences)` picks the locale for i18n
 * locale detection, called with the configured `i18n.locales` as the
 * preferences. vinext's counterpart is `detectLocaleFromAcceptLanguage`, which
 * returns `null` where Next.js returns `""`.
 *
 * Locale detection always passes the configured locales, so the empty and
 * missing header cases run with preferences here; Next.js returns `""` for
 * them either way. The upstream cases whose result depends on calling
 * `acceptLanguage` without preferences (or with an empty array) are left out:
 * Next.js only calls it that way outside locale detection.
 */
import { describe, expect, it } from "vite-plus/test";
import { detectLocaleFromAcceptLanguage } from "../../packages/vinext/src/server/pages-i18n.js";

function acceptLanguage(header: string | null | undefined, preferences: string[]): string {
  return (
    detectLocaleFromAcceptLanguage(header, {
      locales: preferences,
      defaultLocale: preferences[0],
    }) ?? ""
  );
}

describe("acceptLanguage", () => {
  it("returns an empty string with header is empty", () => {
    const language = acceptLanguage("", ["en", "da"]);
    expect(language).toEqual("");
  });

  it("returns empty string if header is missing", () => {
    // `headers.get()` gives `null` for a missing header; Next.js gets `undefined`.
    expect(acceptLanguage(undefined, ["en", "da"])).toEqual("");
    expect(acceptLanguage(null, ["en", "da"])).toEqual("");
  });

  it("returns empty string if none of the preferences match", () => {
    const language = acceptLanguage("da, en-GB, en", ["es"]);
    expect(language).toEqual("");
  });

  it("returns first preference if header has * and is unmatched", () => {
    const language = acceptLanguage("da, en-GB, *", ["en-US"]);
    expect(language).toEqual("en-US");
  });

  it("returns first found preference that header includes", () => {
    const language = acceptLanguage("da, en-GB, en", ["en-US", "en-GB"]);
    expect(language).toEqual("en-US");
  });

  it("returns preference with highest order when equal weigths", () => {
    expect(acceptLanguage("da, en, en-GB", ["en", "en-GB"])).toEqual("en");
    expect(acceptLanguage("da, en, en-GB", ["en-GB", "en"])).toEqual("en-GB");
  });

  it("return language with heighest weight", () => {
    const language = acceptLanguage("da;q=0.5, en;q=1", ["da", "en"]);
    expect(language).toEqual("en");
  });

  it("ignores preference case when matching", () => {
    const language = acceptLanguage("da, en-GB, en-us", ["en-gb", "en-us"]); // en-GB vs en-gb
    expect(language).toEqual("en-gb");
  });

  it("returns language using range match", () => {
    expect(acceptLanguage("da", ["da-DK"])).toEqual("da-DK");
    expect(acceptLanguage("en-US, en", ["en-GB", "en-US"])).toEqual("en-GB");
    expect(acceptLanguage("da, en", ["da-DK", "en-GB"])).toEqual("da-DK");
    expect(acceptLanguage("en, da", ["da-DK", "en-GB"])).toEqual("da-DK");
    expect(acceptLanguage("en, da", ["en", "en-GB"])).toEqual("en");
    expect(acceptLanguage("da, en-GB", ["da-DK", "en-GB"])).toEqual("da-DK");
    expect(acceptLanguage("en, en-GB", ["en-US", "en-GB", "da-DK"])).toEqual("en-US");
  });

  it("explicit preference overrides range match", () => {
    expect(acceptLanguage("da, en-GB", ["da-DK", "en-GB", "da"])).toEqual("en-GB");
  });
});
