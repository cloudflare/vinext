"use server";

export async function ping(value: string) {
  return `pong:${value}`;
}
