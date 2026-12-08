import { getHtmlLimitedBotRegex, isOversizedUserAgent } from "../utils/html-limited-bots.js";

export function shouldServeStreamingMetadata(
  userAgent: string,
  htmlLimitedBots: string | undefined,
): boolean {
  // An oversized UA is not a bot worth identifying; skip the regex entirely.
  if (!userAgent || isOversizedUserAgent(userAgent)) return true;
  return !getHtmlLimitedBotRegex(htmlLimitedBots).test(userAgent);
}
