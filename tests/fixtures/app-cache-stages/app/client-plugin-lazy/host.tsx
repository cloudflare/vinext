"use client";
import { lazy, Suspense } from "react";
import { loadWidget } from "./loader";

// Its import() is written by a plugin that runs after vinext's.
const Widget = lazy(loadWidget);

export function PluginLazyHost() {
  return (
    <Suspense fallback={<p>client plugin lazy loading</p>}>
      <Widget />
    </Suspense>
  );
}
