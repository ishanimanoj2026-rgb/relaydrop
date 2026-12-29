/**
 * Computes SHA-256 hex digest for a single chunk Blob using Web Crypto.
 * Returns null on insecure non-localhost HTTP contexts where crypto.subtle is unavailable.
 */
export async function sha256Blob(blob) {
  if (!globalThis.crypto || !globalThis.crypto.subtle) {
    return null;
  }
  const buffer = await blob.arrayBuffer();
  const digest = await globalThis.crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}
