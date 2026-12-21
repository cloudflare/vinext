export const marker = import.meta.url;
export { instance } from "./shared.mjs";
export { instance as queried } from "./shared.mjs?mode=x";
export const chunk = () => import("./chunk.mjs");
