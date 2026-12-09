/**
 * The text `next build` prints for a TypeScript diagnostic: the file and
 * position, "Type error: <message>" and a code frame, with friendlier
 * messages for typed `<Link href>` routes and for page, layout and route
 * exports checked through the generated `<distDir>/types` files.
 *
 * Ported from Next.js: packages/next/src/lib/typescript/diagnosticFormatter.ts
 * https://github.com/vercel/next.js/blob/v16.4.6/packages/next/src/lib/typescript/diagnosticFormatter.ts
 */
import path from "pathslash";
import { codeFrameColumns } from "./code-frame.js";
import { paint } from "./log.js";
import type {
  DiagnosticMessageChain,
  TypeScriptApi,
  TypeScriptDiagnostic,
} from "./typescript-api.js";

function getFormattedLinkDiagnosticMessageText(
  diagnostic: TypeScriptDiagnostic,
  bold: (text: string) => string,
): string | undefined {
  const message = diagnostic.messageText;
  if (typeof message === "string" && diagnostic.code === 2322) {
    const match =
      message.match(/Type '"(.+)"' is not assignable to type 'RouteImpl<.+> \| UrlObject'\./) ||
      message.match(/Type '"(.+)"' is not assignable to type 'UrlObject \| RouteImpl<.+>'\./);
    if (match) {
      const [, href] = match;
      return `"${bold(href)}" is not an existing route. If it is intentional, please type it explicitly with \`as Route\`.`;
    }
    if (message === "Type 'string' is not assignable to type 'UrlObject'.") {
      const relatedMessage = diagnostic.relatedInformation?.[0]?.messageText;
      if (
        typeof relatedMessage === "string" &&
        /The expected type comes from property 'href' which is declared here on type 'IntrinsicAttributes & /.test(
          relatedMessage,
        )
      ) {
        return "Invalid `href` property of `Link`: the route does not exist. If it is intentional, please type it explicitly with `as Route`.";
      }
    }
  } else if (typeof message === "string" && diagnostic.code === 2820) {
    const match =
      message.match(
        /Type '"(.+)"' is not assignable to type 'RouteImpl<.+> \| UrlObject'\. Did you mean '"(.+)"'?/,
      ) ||
      message.match(
        /Type '"(.+)"' is not assignable to type 'UrlObject \| RouteImpl<.+>'\. Did you mean '"(.+)"'?/,
      );
    if (match) {
      const [, href, suggestion] = match;
      return `"${bold(href)}" is not an existing route. Did you mean "${bold(suggestion)}" instead? If it is intentional, please type it explicitly with \`as Route\`.`;
    }
  }
  return undefined;
}

function getFormattedLayoutAndPageDiagnosticMessageText(
  relativeSourceFilepath: string,
  diagnostic: TypeScriptDiagnostic,
  bold: (text: string) => string,
): string | undefined {
  const message: { messageText: string; code: number; next?: DiagnosticMessageChain[] } =
    typeof diagnostic.messageText === "string"
      ? { messageText: diagnostic.messageText, code: diagnostic.code }
      : diagnostic.messageText;
  const messageText = message.messageText;
  if (typeof messageText !== "string") return undefined;

  const type = /page\.[^.]+$/.test(relativeSourceFilepath)
    ? "Page"
    : /route\.[^.]+$/.test(relativeSourceFilepath)
      ? "Route"
      : "Layout";
  const newLine = (indent: number) => "\n" + " ".repeat(indent * 2);

  // Error codes: https://github.com/Microsoft/TypeScript/blob/main/src/compiler/diagnosticMessages.json
  switch (message.code) {
    case 2344: {
      const filepathAndType = messageText.match(/typeof import\("(.+)"\)/);
      if (filepathAndType) {
        let main = `${type} "${bold(relativeSourceFilepath)}" does not match the required types of a Next.js ${type}.`;
        const processNext = (indent: number, next?: DiagnosticMessageChain[]): void => {
          if (!next) return;
          for (const item of next) {
            switch (item.code) {
              case 2200: {
                const mismatchedField = item.messageText.match(/The types of '(.+)'/);
                if (mismatchedField) {
                  main += newLine(indent) + `"${bold(mismatchedField[1])}" has the wrong type:`;
                }
                break;
              }
              case 2322: {
                const types = item.messageText.match(
                  /Type '(.+)' is not assignable to type '(.+)'./,
                );
                if (types) {
                  main += newLine(indent);
                  if (types[2] === "PageComponent" || types[2] === "LayoutComponent") {
                    main += `The exported ${type} component isn't correctly typed.`;
                  } else {
                    main += `Expected "${bold(
                      types[2].replace('"__invalid_negative_number__"', "number (>= 0)"),
                    )}", got "${bold(types[1])}".`;
                  }
                }
                break;
              }
              case 2326: {
                const invalidConfig = item.messageText.match(
                  /Types of property '(.+)' are incompatible\./,
                );
                main +=
                  newLine(indent) +
                  `Invalid configuration${invalidConfig ? ` "${bold(invalidConfig[1])}"` : ""}:`;
                break;
              }
              case 2530: {
                const invalidField = item.messageText.match(
                  /Property '(.+)' is incompatible with index signature/,
                );
                if (invalidField) {
                  main +=
                    newLine(indent) +
                    `"${bold(invalidField[1])}" is not a valid ${type} export field.`;
                }
                return;
              }
              case 2739: {
                const invalidProp = item.messageText.match(
                  /Type '(.+)' is missing the following properties from type '(.+)'/,
                );
                if (
                  invalidProp &&
                  (invalidProp[1] === "LayoutProps" || invalidProp[1] === "PageProps")
                ) {
                  main +=
                    newLine(indent) + `Prop "${invalidProp[2]}" is incompatible with the ${type}.`;
                }
                break;
              }
              case 2559: {
                const invalid = item.messageText.match(/Type '(.+)' has/);
                if (invalid) main += newLine(indent) + `Type "${bold(invalid[1])}" isn't allowed.`;
                break;
              }
              case 2741: {
                const incompatPageProp = item.messageText.match(
                  /Property '(.+)' is missing in type 'PageProps'/,
                );
                if (incompatPageProp) {
                  main +=
                    newLine(indent) +
                    `Prop "${bold(incompatPageProp[1])}" will never be passed. Remove it from the component's props.`;
                } else {
                  const extraLayoutProp = item.messageText.match(
                    /Property '(.+)' is missing in type 'LayoutProps' but required in type '(.+)'/,
                  );
                  if (extraLayoutProp) {
                    main +=
                      newLine(indent) +
                      `Prop "${bold(extraLayoutProp[1])}" is not valid for this Layout, remove it to fix.`;
                  }
                }
                break;
              }
              default:
            }
            processNext(indent + 1, item.next);
          }
        };
        processNext(1, message.next);
        return main;
      }

      const invalidExportFnArg = messageText.match(
        /Type 'OmitWithTag<(.+), .+, "(.+)">' does not satisfy the constraint/,
      );
      if (invalidExportFnArg) {
        return `${type} "${bold(relativeSourceFilepath)}" has an invalid "${bold(
          invalidExportFnArg[2],
        )}" export:\n  Type "${bold(invalidExportFnArg[1])}" is not valid.`;
      }

      const processNextItems = (indent: number, next?: DiagnosticMessageChain[]): string => {
        if (!next) return "";
        let result = "";
        for (const item of next) {
          if (item.code === 2322) {
            const types = item.messageText.match(/Type '(.+)' is not assignable to type '(.+)'./);
            if (types) {
              result += newLine(indent) + `Expected "${bold(types[2])}", got "${bold(types[1])}".`;
            }
          }
          result += processNextItems(indent + 1, item.next);
        }
        return result;
      };

      const invalidParamFn = messageText.match(
        /Type '{ __tag__: (.+); __param_position__: "(.*)"; __param_type__: (.+); }' does not satisfy/,
      );
      if (invalidParamFn) {
        return (
          `${type} "${bold(relativeSourceFilepath)}" has an invalid ${invalidParamFn[1]} export:\n  Type "${bold(
            invalidParamFn[3],
          )}" is not a valid type for the function's ${invalidParamFn[2]} argument.` +
          processNextItems(1, message.next)
        );
      }

      const invalidExportFnReturn = messageText.match(
        /Type '{ __tag__: "(.+)"; __return_type__: (.+); }' does not satisfy/,
      );
      if (invalidExportFnReturn) {
        return (
          `${type} "${bold(relativeSourceFilepath)}" has an invalid export:\n  "${bold(
            invalidExportFnReturn[2],
          )}" is not a valid ${invalidExportFnReturn[1]} return type:` +
          processNextItems(1, message.next)
        );
      }
      break;
    }
    case 2345: {
      const filepathAndInvalidExport = messageText.match(
        /'typeof import\("(.+)"\)'.+Impossible<"(.+)">/,
      );
      if (filepathAndInvalidExport) {
        return `${type} "${bold(relativeSourceFilepath)}" exports an invalid "${bold(
          filepathAndInvalidExport[2],
        )}" field. ${type} should only export a default React component and configuration options. Learn more: https://nextjs.org/docs/messages/invalid-segment-export`;
      }
      break;
    }
    case 2559: {
      const invalid = messageText.match(/Type '(.+)' has no properties in common with type '(.+)'/);
      if (invalid) {
        return `${type} "${bold(relativeSourceFilepath)}" contains an invalid type "${bold(
          invalid[1],
        )}" as ${invalid[2]}.`;
      }
      break;
    }
    default:
  }
  return undefined;
}

function getAppEntrySourceFilePath(baseDir: string, diagnostic: TypeScriptDiagnostic): string {
  const sourceFilepath = diagnostic.file?.text.trim().match(/^\/\/ File: (.+)\n/)?.[1] || "";
  return path.relative(baseDir, sourceFilepath);
}

export function getFormattedDiagnostic(
  ts: TypeScriptApi,
  baseDir: string,
  distDir: string,
  diagnostic: TypeScriptDiagnostic,
  isAppDirEnabled: boolean | undefined,
  color: boolean,
): string {
  const bold = (text: string) => paint(color, "bold", text);
  const cyan = (text: string) => paint(color, "cyan", text);
  const yellow = (text: string) => paint(color, "yellow", text);

  // An error in the generated `<distDir>/types` files is about the page,
  // layout or route that file checks.
  const isLayoutOrPageError =
    Boolean(isAppDirEnabled) &&
    Boolean(diagnostic.file?.fileName.startsWith(path.join(baseDir, distDir, "types")));

  const appPath = isLayoutOrPageError ? getAppEntrySourceFilePath(baseDir, diagnostic) : null;
  const linkReason = getFormattedLinkDiagnosticMessageText(diagnostic, bold);
  const appReason =
    !linkReason && isLayoutOrPageError && appPath
      ? getFormattedLayoutAndPageDiagnosticMessageText(appPath, diagnostic, bold)
      : undefined;
  const reason =
    linkReason || appReason || ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");

  let message = "";
  switch (diagnostic.category) {
    case ts.DiagnosticCategory.Warning:
      message += paint(color, ["yellow", "bold"], "Type warning") + ": ";
      break;
    case ts.DiagnosticCategory.Error:
      message += paint(color, ["red", "bold"], "Type error") + ": ";
      break;
    default:
      message +=
        paint(
          color,
          ["cyan", "bold"],
          diagnostic.category === ts.DiagnosticCategory.Suggestion ? "Suggestion" : "Info",
        ) + ": ";
  }
  message += reason + "\n";

  if (!isLayoutOrPageError && diagnostic.file) {
    const position = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start!);
    const line = position.line + 1;
    const character = position.character + 1;
    let fileName = path.posix.normalize(
      path.relative(baseDir, diagnostic.file.fileName).replace(/\\/g, "/"),
    );
    if (!fileName.startsWith(".")) fileName = "./" + fileName;
    message =
      cyan(fileName) +
      ":" +
      yellow(String(line)) +
      ":" +
      yellow(String(character)) +
      "\n" +
      message;

    const codeFrame = codeFrameColumns(
      diagnostic.file.getFullText(),
      { line, column: character },
      { color },
    );
    if (codeFrame) message += "\n" + codeFrame;
  } else if (isLayoutOrPageError && appPath) {
    message = cyan(appPath) + "\n" + message;
  }
  return message;
}
