"use server";

export async function createAccount(name: string): Promise<string> {
  return `account:${name}`;
}
