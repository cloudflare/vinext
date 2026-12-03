import { describe, expect, it } from "vite-plus/test";
import {
  fromFetchRequestMethod,
  isFetchForbiddenMethod,
  isFetchForbiddenStandIn,
  toFetchRequestMethod,
} from "../packages/vinext/src/server/fetch-forbidden-method.js";

describe("Fetch-forbidden method stand-ins", () => {
  it("round-trips TRACE, TRACK and CONNECT through a stand-in Fetch accepts", () => {
    for (const method of ["TRACE", "TRACK", "CONNECT"]) {
      const standIn = toFetchRequestMethod(method)!;
      expect(new Request("http://localhost/", { method: standIn }).method).toBe(standIn);
      expect(isFetchForbiddenMethod(standIn)).toBe(true);
      expect(isFetchForbiddenStandIn(standIn)).toBe(true);
      expect(isFetchForbiddenStandIn(method)).toBe(false);
      expect(fromFetchRequestMethod(standIn)).toBe(method);
    }
  });

  it("leaves other methods, including unknown stand-in-shaped ones, alone", () => {
    for (const method of ["GET", "POST", "PROPFIND", "VINEXT-FORBIDDEN-FOO"]) {
      expect(toFetchRequestMethod(method)).toBe(method);
      expect(fromFetchRequestMethod(method)).toBe(method);
      expect(isFetchForbiddenMethod(method)).toBe(false);
      expect(isFetchForbiddenStandIn(method)).toBe(false);
    }
  });
});
