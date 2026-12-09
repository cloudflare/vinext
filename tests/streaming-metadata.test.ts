import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { PRERENDER_PAGE_REQUEST_HEADERS } from "../packages/vinext/src/build/prerender.js";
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

// Ported from Next.js: test/e2e/app-dir/metadata-streaming-cache-components/
// metadata-streaming-cache-components-wildcard-bots.test.ts. Next.js's export
// renders with a headerless mocked request and `serveStreamingMetadata: true`
// (export/worker.ts), so `htmlLimitedBots: /.*/` doesn't make the build block
// on a generateMetadata() that reads request data.
describe("build prerender requests", () => {
  it("carry no User-Agent an htmlLimitedBots pattern could take for a bot", async () => {
    const received: Array<string | undefined> = [];
    const server = createServer((request, response) => {
      received.push(request.headers["user-agent"]);
      response.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/partial`;
      await (await fetch(url)).arrayBuffer();
      await (await fetch(url, { headers: { ...PRERENDER_PAGE_REQUEST_HEADERS } })).arrayBuffer();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    // Node's fetch names itself, which `.*` matches.
    expect(shouldServeStreamingMetadata(received[0] ?? "", ".*")).toBe(false);
    expect(received[1] ?? "").toBe("");
    expect(shouldServeStreamingMetadata(received[1] ?? "", ".*")).toBe(true);
  });
});
