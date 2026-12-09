import {
  decryptActionBoundArgs as decryptBoundValue,
  encryptActionBoundArgs as encryptBoundValue,
} from "@vitejs/plugin-rsc/utils/encryption-runtime";
import { runWithoutSyncIOTracking } from "./internal/sync-io.js";

// Like Next.js (encryption.ts `encodeActionBoundArg`), an inline Server
// Action's closure captures are encrypted together with the action's id, so a
// ciphertext issued for one action cannot be replayed as another action's
// captures, even when both actions are reachable from the same page.
export function encryptActionBoundArgs(actionId: string, captures: unknown[]): Promise<string> {
  // The encryption draws its IV from `crypto.getRandomValues()`. That is the
  // framework's randomness, not the page's sync IO: Next.js draws it outside
  // the work unit store (`workUnitAsyncStorage.exit(() =>
  // crypto.getRandomValues(randomBytes))`), so a prerendered page passing an
  // inline action with captures still prerenders. Tracked, it would abort the
  // prerender and fail the build with "encountered the unstable value
  // `crypto.getRandomValues()`". plugin-rsc serializes the captures inside the
  // same call, so that Flight render is untracked too.
  return runWithoutSyncIOTracking(() => encryptBoundValue([actionId, captures]));
}

export async function decryptActionBoundArgs(
  actionId: string,
  encrypted: string | PromiseLike<string>,
): Promise<unknown[]> {
  const payload = await decryptBoundValue(Promise.resolve(encrypted));
  if (!Array.isArray(payload) || payload[0] !== actionId || !Array.isArray(payload[1])) {
    throw new Error("Invalid Server Action payload: failed to decrypt.");
  }
  return payload[1];
}
