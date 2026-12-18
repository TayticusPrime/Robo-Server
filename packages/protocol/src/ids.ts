/**
 * Random ID that works in Node and in browsers, including insecure (plain http) pages
 * where `crypto.randomUUID` is unavailable.
 */
export function randomId(prefix?: string): string {
  const bytes = new Uint8Array(12);
  globalThis.crypto.getRandomValues(bytes);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return prefix ? `${prefix}-${hex}` : hex;
}

/** Rules for endpoint IDs: 1-128 characters of letters, digits, and . _ : - */
export const ENDPOINT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export function isValidEndpointId(id: string): boolean {
  return ENDPOINT_ID_PATTERN.test(id);
}
