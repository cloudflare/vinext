// Ported from Next.js: test/e2e/app-document-import-order/sideEffectModule.js
const callArguments: string[] = [];

export default function sideEffect(arg: string): string[] {
  callArguments.push(arg);
  return callArguments;
}

// vinext addition: read the calls at request time without recording one.
export function recordedSideEffects(): string[] {
  return [...callArguments];
}
