// The fixture's local test packages (__test_packages__) ship plain
// JavaScript. The build type-checks the app as `next build` does, and under
// `strict` an untyped import is an error (TS7016), so their APIs are declared
// here. A declaration file inside each package would only reach the pnpm
// store copy on the next install.
declare module "fake-styled-lib" {
  export function styledLabel(text: string): string;
}

declare module "fake-cjs-theme-lib" {
  export function themeLabel(text: string): string;
}
