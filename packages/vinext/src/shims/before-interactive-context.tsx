import React from "react";

/**
 * A `<Script strategy="beforeInteractive">` captured during SSR.
 *
 * The Script shim hands these records to the SSR pipeline through
 * `BeforeInteractiveContext` instead of rendering the `<script>` tag inline.
 * The pipeline then emits the captured tag immediately after `<head>` opens,
 * so the script runs before any React-hoisted stylesheets or modulepreload
 * links. Matches the standard no-flash dark-mode pattern.
 *
 * Both inline (`children`/`dangerouslySetInnerHTML`) and external (`src`)
 * beforeInteractive scripts flow through here, mirroring Next.js which registers
 * inline and src beforeInteractive scripts equally in the App Router runtime
 * (`(self.__next_s=...).push(...)`). An entry has `src` set for external
 * scripts and `content` set for inline scripts (never both).
 */
export type BeforeInteractiveInlineScript = {
  /** Optional id attribute. */
  id?: string;
  /** External script URL. Set for src beforeInteractive scripts. */
  src?: string;
  /**
   * Raw inline script content, exactly as the author wrote it. The renderer
   * encodes it as HTML-safe JSON, never as raw HTML. Set for inline
   * beforeInteractive scripts; omitted for src scripts.
   */
  content?: string;
  /** Nonce to emit on the `<script>` tag, when CSP is enabled. */
  nonce?: string;
  /**
   * Additional HTML attributes to emit on the tag. Booleans render as the
   * bare attribute name; strings render as `name="value"`. Reserved keys
   * (id, nonce, src, children, dangerouslySetInnerHTML, strategy) are
   * filtered out by the registrar.
   */
  attributes?: Record<string, string | boolean>;
};

/**
 * What the SSR pipeline did with a registered script:
 *   - "hoisted": it is emitted right after `<head>` opens, so the Script shim
 *     renders nothing in place.
 *   - "app-runtime": the head was already sent (the Script rendered inside a
 *     Suspense boundary that resolved after the shell), so the Script shim
 *     renders Next.js's `(self.__next_s=self.__next_s||[]).push(...)` record
 *     in place and the App Router bootstrap loads it
 *     (server/app-before-interactive-runtime.ts).
 * A registrar that returns nothing is treated as "hoisted".
 */
export type BeforeInteractiveRegistration = "hoisted" | "app-runtime";

export type RegisterBeforeInteractiveInlineScript = (
  script: BeforeInteractiveInlineScript,
) => BeforeInteractiveRegistration | void;

export const BeforeInteractiveContext =
  React.createContext<RegisterBeforeInteractiveInlineScript | null>(null);

export function useBeforeInteractiveRegister(): RegisterBeforeInteractiveInlineScript | null {
  return React.useContext(BeforeInteractiveContext);
}
