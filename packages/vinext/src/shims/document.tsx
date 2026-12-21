/**
 * next/document shim
 *
 * Provides Html, Head, Main, NextScript, and the class-based Document API for
 * custom Pages Router documents. Vinext's renderer replaces the Main and
 * NextScript placeholders with the rendered page and hydration scripts.
 */
import React from "react";
import type {
  DocumentContext,
  DocumentInitialProps,
  DocumentProps,
} from "@vinext/types/next/upstream/dist/shared/lib/utils";
import type { HtmlProps } from "@vinext/types/next/upstream/dist/shared/lib/html-context.shared-runtime";
import { safeJsonStringify } from "../server/html.js";
import {
  DOCUMENT_HEAD_CLOSE_ATTRIBUTE,
  DOCUMENT_HEAD_OPEN_ATTRIBUTE,
  getDocumentMainPlaceholder,
  getDocumentScriptsPlaceholder,
  useDocumentPlaceholderToken,
} from "./document-placeholders.js";

const documentAssetMarkerAttributes = {
  headNonce: "data-vinext-head-nonce",
  headCrossOrigin: "data-vinext-head-cross-origin",
  scriptNonce: "data-vinext-script-nonce",
  scriptCrossOrigin: "data-vinext-script-cross-origin",
} as const;

export type { DocumentContext, DocumentInitialProps, DocumentProps };

export type OriginProps = {
  nonce?: string;
  crossOrigin?: "anonymous" | "use-credentials" | "" | undefined;
  children?: React.ReactNode;
};

type DocumentFiles = {
  sharedFiles: readonly string[];
  pageFiles: readonly string[];
  allFiles: readonly string[];
};

type HeadProps = OriginProps & React.ComponentPropsWithoutRef<"head">;
const HtmlContext = React.createContext<HtmlProps | undefined>(undefined);

export function Html(
  props: React.DetailedHTMLProps<React.HtmlHTMLAttributes<HTMLHtmlElement>, HTMLHtmlElement>,
): React.ReactElement {
  return <html {...props} />;
}

// oxlint-disable-next-line no-redeclare, typescript/consistent-type-definitions, typescript/no-unsafe-declaration-merging -- type-only class augmentation avoids emitting a Babel-incompatible declare field
export interface Head {
  context: HtmlProps;
}

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging
export class Head extends React.Component<HeadProps> {
  static contextType = HtmlContext;

  getCssLinks(_files: DocumentFiles): React.ReactElement[] | null {
    return null;
  }

  getPreloadDynamicChunks(): Array<React.ReactElement | null> {
    return [];
  }

  getPreloadMainLinks(_files: DocumentFiles): React.ReactElement[] | null {
    return null;
  }

  getBeforeInteractiveInlineScripts(): React.ReactElement[] {
    return [];
  }

  getDynamicChunks(_files: DocumentFiles): Array<React.ReactElement | null> {
    return [];
  }

  getPreNextScripts(): React.ReactElement {
    return <></>;
  }

  getScripts(_files: DocumentFiles): React.ReactElement[] {
    return [];
  }

  getPolyfillScripts(): React.ReactElement[] {
    return [];
  }

  render(): React.ReactElement {
    const { children, nonce, crossOrigin, ...props } = this.props;
    return (
      <DocumentHeadElement
        {...props}
        {...(nonce ? { [documentAssetMarkerAttributes.headNonce]: nonce } : {})}
        {...(crossOrigin ? { [documentAssetMarkerAttributes.headCrossOrigin]: crossOrigin } : {})}
      >
        {children}
      </DocumentHeadElement>
    );
  }
}

function DocumentHeadElement({
  children,
  ...props
}: React.ComponentPropsWithoutRef<"head">): React.ReactElement {
  const token = useDocumentPlaceholderToken();
  // The renderer inserts `next/head` output after the opening tag, which ends
  // at the open marker attribute, and asset tags at the closing <template>.
  return (
    <head {...props} {...(token ? { [DOCUMENT_HEAD_OPEN_ATTRIBUTE]: token } : {})}>
      {children}
      {token ? <template {...{ [DOCUMENT_HEAD_CLOSE_ATTRIBUTE]: token }} /> : null}
    </head>
  );
}

export function Main(): React.ReactElement {
  const token = useDocumentPlaceholderToken();
  return (
    <div id="__next" dangerouslySetInnerHTML={{ __html: getDocumentMainPlaceholder(token) }} />
  );
}

// oxlint-disable-next-line no-redeclare, typescript/consistent-type-definitions, typescript/no-unsafe-declaration-merging -- type-only class augmentation avoids emitting a Babel-incompatible declare field
export interface NextScript {
  context: HtmlProps;
}

// oxlint-disable-next-line typescript/no-unsafe-declaration-merging
export class NextScript extends React.Component<OriginProps> {
  static contextType = HtmlContext;

  getDynamicChunks(_files: DocumentFiles): Array<React.ReactElement | null> {
    return [];
  }

  getPreNextScripts(): React.ReactElement {
    return <></>;
  }

  getScripts(_files: DocumentFiles): React.ReactElement[] {
    return [];
  }

  getPolyfillScripts(): React.ReactElement[] {
    return [];
  }

  static getInlineScriptSource(context: Readonly<HtmlProps>): string {
    // Matches Next.js: the returned string is embedded in an inline <script>,
    // so it must be HTML-escaped like the framework's own __NEXT_DATA__ tag.
    return safeJsonStringify(context.__NEXT_DATA__);
  }

  render(): React.ReactElement {
    const { nonce, crossOrigin } = this.props;
    return (
      <NextScriptPlaceholder
        {...(nonce ? { [documentAssetMarkerAttributes.scriptNonce]: nonce } : {})}
        {...(crossOrigin ? { [documentAssetMarkerAttributes.scriptCrossOrigin]: crossOrigin } : {})}
      />
    );
  }
}

function NextScriptPlaceholder(props: Record<string, string>): React.ReactElement {
  const token = useDocumentPlaceholderToken();
  return (
    <span {...props} dangerouslySetInnerHTML={{ __html: getDocumentScriptsPlaceholder(token) }} />
  );
}

// `next/document` is CommonJS in Next.js with `__esModule` set
// (packages/next/dist/pages/_document.js), so a CommonJS dependency's
// `__importDefault(require("next/document")).default` is the `Document` class.
export const __esModule = true;

// oxlint-disable-next-line @typescript-eslint/no-empty-object-type
export default class Document<P = {}> extends React.Component<DocumentProps & P> {
  static getInitialProps(ctx: DocumentContext): Promise<DocumentInitialProps> {
    return ctx.defaultGetInitialProps(ctx);
  }

  render(): React.ReactElement {
    return (
      <Html>
        <Head />
        <body>
          <Main />
          <NextScript />
        </body>
      </Html>
    );
  }
}
