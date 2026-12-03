// Ported from Next.js: test/e2e/app-document-import-order/sideEffectModule.js
const callArguments: string[] = [];

export default function sideEffect(arg: string): string[] {
  callArguments.push(arg);
  return callArguments;
}

// vinext addition: read the calls without recording one, so an API route can
// show which root component side effects ran before it loaded.
export function recordedSideEffects(): string[] {
  return [...callArguments];
}
