"use server";

import { recordCall } from "./state";

export async function recordClick(key: string) {
  recordCall(key);
}
