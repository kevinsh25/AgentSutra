// Pure parts of web/push.mjs, kept apart so they can be tested without a browser.
export const keyBytes = text => Uint8Array.from(atob(text.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));

// True when a browser subscription was made with this public key. A subscription made with another key is refused by the push service.
export function sameKey(existing, publicKey) {
  if (!existing || !publicKey) return false;
  const a = new Uint8Array(existing), b = keyBytes(publicKey);
  return a.length === b.length && a.every((byte, index) => byte === b[index]);
}
