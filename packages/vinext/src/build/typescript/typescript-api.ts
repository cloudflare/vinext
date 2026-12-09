/**
 * The part of the TypeScript compiler API the build type check uses.
 *
 * The check runs the project's own `typescript` (resolved from the project, as
 * Next.js does), never one vinext ships, so vinext describes the surface it
 * calls instead of importing the types of whatever TypeScript is installed in
 * its own workspace (TypeScript 7 has no JavaScript API at all).
 */

export type DiagnosticMessageChain = {
  messageText: string;
  category: number;
  code: number;
  next?: DiagnosticMessageChain[];
};

export type TypeScriptSourceFile = {
  fileName: string;
  text: string;
  getLineAndCharacterOfPosition(position: number): { line: number; character: number };
  getFullText(): string;
};

export type TypeScriptDiagnostic = {
  file: TypeScriptSourceFile | undefined;
  start: number | undefined;
  messageText: string | DiagnosticMessageChain;
  category: number;
  code: number;
  relatedInformation?: TypeScriptDiagnostic[];
};

export type CompilerOptions = Record<string, unknown>;

export type ParsedCommandLine = {
  options: CompilerOptions;
  fileNames: string[];
  errors: TypeScriptDiagnostic[];
};

export type TypeScriptProgram = {
  emit(): { diagnostics: readonly TypeScriptDiagnostic[] };
  getSourceFiles(): readonly unknown[];
};

type FormatDiagnosticsHost = {
  getCanonicalFileName(fileName: string): string;
  getCurrentDirectory(): string;
  getNewLine(): string;
};

export type TypeScriptSystem = {
  readFile(path: string, encoding?: string): string | undefined;
  getCurrentDirectory(): string;
  readDirectory(
    path: string,
    extensions?: readonly string[],
    exclude?: readonly string[],
    include?: readonly string[],
    depth?: number,
  ): string[];
};

export type TypeScriptApi = {
  version: string;
  sys: TypeScriptSystem;
  ModuleKind: {
    ESNext: number;
    ES2020: number;
    Preserve?: number;
    NodeNext: number;
    Node16: number;
    CommonJS: number;
    AMD: number;
  };
  ModuleResolutionKind: {
    Bundler: number;
    Node16: number;
    NodeNext: number;
    Node10?: number;
    NodeJs?: number;
    Node12?: number;
  };
  JsxEmit: { ReactJSX: number };
  DiagnosticCategory: { Warning: number; Error: number; Suggestion: number; Message: number };
  readConfigFile(
    fileName: string,
    readFile: (path: string) => string | undefined,
  ): { config?: unknown; error?: TypeScriptDiagnostic };
  parseJsonConfigFileContent(
    json: unknown,
    host: TypeScriptSystem,
    basePath: string,
  ): ParsedCommandLine;
  formatDiagnostic(diagnostic: TypeScriptDiagnostic, host: FormatDiagnosticsHost): string;
  flattenDiagnosticMessageText(
    messageText: string | DiagnosticMessageChain | undefined,
    newLine: string,
  ): string;
  createProgram(rootNames: readonly string[], options: CompilerOptions): TypeScriptProgram;
  createIncrementalProgram(options: {
    rootNames: readonly string[];
    options: CompilerOptions;
  }): TypeScriptProgram;
  getPreEmitDiagnostics(program: TypeScriptProgram): readonly TypeScriptDiagnostic[];
};
