import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { shouldServeStreamingMetadata } from "../packages/vinext/src/server/streaming-metadata.js";
import {
  getHtmlLimitedBotRegex,
  isBotUserAgent,
  MAX_USER_AGENT_LENGTH,
} from "../packages/vinext/src/utils/html-limited-bots.js";

afterEach(() => vi.restoreAllMocks());

describe("streaming metadata bot matching", () => {
  it("reuses compiled html-limited bot regexes by source", () => {
    expect(getHtmlLimitedBotRegex("Minibot")).toBe(getHtmlLimitedBotRegex("Minibot"));
  });

  it("falls back to the default bot list for falsy config sources", () => {
    expect(shouldServeStreamingMetadata("Twitterbot", "")).toBe(false);
    expect(shouldServeStreamingMetadata("HeadlessChrome", "")).toBe(true);
  });

  // Ported from Next.js: vercel/next.js#100604 (commit 7499b03), after 16.4.6.
  // https://github.com/cloudflare/vinext/issues/4219
  it("treats oversized built-in bot User-Agents as non-bots without running the regex", () => {
    const botRegex = getHtmlLimitedBotRegex(undefined);
    const testSpy = vi.spyOn(botRegex, "test");
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const userAgent = "a".repeat(MAX_USER_AGENT_LENGTH) + "Bingbot";

    expect(shouldServeStreamingMetadata(userAgent, undefined)).toBe(true);
    expect(isBotUserAgent(userAgent)).toBe(false);
    expect(isBotUserAgent("a".repeat(MAX_USER_AGENT_LENGTH) + "Googlebot")).toBe(false);
    expect(testSpy).not.toHaveBeenCalled();
    // Warned once, not once per request.
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it("does not run a configured htmlLimitedBots regex for oversized User-Agents", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const botRegex = getHtmlLimitedBotRegex("Minibot");
    const testSpy = vi.spyOn(botRegex, "test");
    const userAgent = "a".repeat(MAX_USER_AGENT_LENGTH) + "Minibot";

    expect(shouldServeStreamingMetadata(userAgent, "Minibot")).toBe(true);
    expect(isBotUserAgent(userAgent, "Minibot")).toBe(false);
    expect(testSpy).not.toHaveBeenCalled();
  });

  it("still detects bots at the length limit and -Google crawlers", () => {
    const userAgent = "Bingbot".padEnd(MAX_USER_AGENT_LENGTH, "a");
    expect(userAgent).toHaveLength(MAX_USER_AGENT_LENGTH);
    expect(shouldServeStreamingMetadata(userAgent, undefined)).toBe(false);
    expect(shouldServeStreamingMetadata("Mediapartners-Google", undefined)).toBe(false);
    expect(shouldServeStreamingMetadata("Google-InspectionTool/1.0", undefined)).toBe(false);
  });

  it("serves blocking metadata to Meta's current crawlers (2024+ UAs)", () => {
    // Meta's post-2024 crawlers don't execute JS — streamed metadata (tags at
    // the end of <body>) is invisible to them, breaking WhatsApp/IG/FB link
    // previews. Deliberate divergence from Next.js's default list, which only
    // carries the legacy facebookexternalhit.
    expect(
      shouldServeStreamingMetadata(
        "meta-externalagent/1.1 (+https://developers.facebook.com/docs/sharing/webmasters/crawler)",
        undefined,
      ),
    ).toBe(false);
    expect(shouldServeStreamingMetadata("meta-externalfetcher/1.1", undefined)).toBe(false);
    // The legacy Meta preview crawler stays covered.
    expect(
      shouldServeStreamingMetadata(
        "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)",
        undefined,
      ),
    ).toBe(false);
    // A user-provided htmlLimitedBots config still replaces the default list.
    expect(shouldServeStreamingMetadata("meta-externalagent/1.1", "Minibot")).toBe(true);
  });
});
