/**
 * The nonce the document's own font or inline styles carry, for a CSP; else
 * its scripts' one, as a document without fonts may have no style to copy.
 */
export function documentStyleNonce(): string {
  for (const selector of ["style[data-vinext-fonts]", "style[nonce]", "script[nonce]"]) {
    const nonce = document.querySelector<HTMLElement>(selector)?.nonce;
    if (nonce) return nonce;
  }
  return "";
}
