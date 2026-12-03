// Ported from Next.js: test/e2e/app-document-import-order/sideEffectModule.js
const callArguments: string[] = [];

export default function sideEffect(arg: string): string[] {
  callArguments.push(arg);
  return callArguments;
}
