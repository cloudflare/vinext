/**
 * Ported from Next.js: test/unit/phaseConstants.test.ts
 * https://github.com/vercel/next.js/blob/canary/test/unit/phaseConstants.test.ts
 *
 * `next.config.js` functions receive one of these phases as their first
 * argument, so the values must match Next.js's exactly.
 */
import { describe, expect, it } from "vite-plus/test";
import {
  PHASE_DEVELOPMENT_SERVER,
  PHASE_EXPORT,
  PHASE_PRODUCTION_BUILD,
  PHASE_PRODUCTION_SERVER,
} from "../../packages/vinext/src/shims/constants.js";

describe("phaseConstants", () => {
  it("should set phases correctly", () => {
    expect(PHASE_EXPORT).toBe("phase-export");
    expect(PHASE_PRODUCTION_BUILD).toBe("phase-production-build");
    expect(PHASE_PRODUCTION_SERVER).toBe("phase-production-server");
    expect(PHASE_DEVELOPMENT_SERVER).toBe("phase-development-server");
  });
});
