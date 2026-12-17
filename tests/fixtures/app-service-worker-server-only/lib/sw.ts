/// <reference lib="webworker" />
import "server-only";

declare const self: ServiceWorkerGlobalScope;
self.addEventListener("install", () => self.skipWaiting());
export {};
