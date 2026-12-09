import type { RscPluginManager } from "@vitejs/plugin-rsc";
import { describe, expect, it, vi } from "vite-plus/test";
import { createOwnServerReferenceClaims } from "../packages/vinext/src/plugins/own-server-reference-claims.js";

function fakeManager() {
  const serverReferences = { replaceClaim: vi.fn(), deleteClaim: vi.fn() };
  return { manager: { serverReferences } as unknown as RscPluginManager, serverReferences };
}

describe("createOwnServerReferenceClaims", () => {
  const meta = { importId: "/app/a.ts", referenceKey: "k", exportNames: ["x"] };

  it("deletes only a claim it made, once", () => {
    const claims = createOwnServerReferenceClaims("owner");
    const { manager, serverReferences } = fakeManager();

    claims.delete(manager, "/app/a.ts");
    expect(serverReferences.deleteClaim).not.toHaveBeenCalled();

    claims.replace(manager, "/app/a.ts", meta);
    expect(serverReferences.replaceClaim).toHaveBeenCalledWith("owner", "/app/a.ts", meta);

    claims.delete(manager, "/app/a.ts");
    claims.delete(manager, "/app/a.ts");
    expect(serverReferences.deleteClaim.mock.calls).toEqual([["owner", "/app/a.ts"]]);
  });

  it("keeps each manager's claims apart", () => {
    const claims = createOwnServerReferenceClaims("owner");
    const first = fakeManager();
    const second = fakeManager();

    claims.replace(first.manager, "/app/a.ts", meta);
    claims.delete(second.manager, "/app/a.ts");
    expect(second.serverReferences.deleteClaim).not.toHaveBeenCalled();

    claims.delete(first.manager, "/app/a.ts");
    expect(first.serverReferences.deleteClaim).toHaveBeenCalledWith("owner", "/app/a.ts");
  });
});
