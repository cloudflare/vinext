"use client";
import dynamic from "next/dynamic";

export const Component = dynamic(() => import("./component"));
// Neither can load a module of the build.
export const loadMessages = (locale: string) => import(`./messages/${locale}.json`);
export const loadUrl = (url: string) => import(url);
