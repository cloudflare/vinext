"use client";

import { defaultImports } from "cjs-default-imports";
import App from "next/app";
import Document from "next/document";
import dynamic from "next/dynamic";
import ErrorComponent from "next/error";
import Form from "next/form";
import Head from "next/head";
import Image from "next/image";
import LegacyImage from "next/legacy/image";
import Link from "next/link";
import Router from "next/router";
import Script from "next/script";

const esmDefaults: Record<string, unknown> = {
  "next/app": App,
  "next/document": Document,
  "next/dynamic": dynamic,
  "next/error": ErrorComponent,
  "next/form": Form,
  "next/head": Head,
  "next/image": Image,
  "next/legacy/image": LegacyImage,
  "next/link": Link,
  "next/router": Router,
  "next/script": Script,
};

// Whether a CommonJS dependency's default import of each entry is the same
// value as an ES module default import of it.
export function DefaultImports() {
  const results = Object.entries(esmDefaults).map(
    ([specifier, value]) =>
      `${specifier}=${(defaultImports as Record<string, unknown>)[specifier] === value}`,
  );
  return <pre id="default-imports">{results.join(" ")}</pre>;
}
