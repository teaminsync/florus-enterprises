/**
 * Normalize GST number: remove all whitespace, uppercase, return null if empty.
 */
export function normalizeGstNumber(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  
  const trimmed = value.trim();
  const noWhitespace = trimmed.replace(/\s/g, '');
  const upper = noWhitespace.toUpperCase();
  
  return upper === '' ? null : upper;
}

/**
 * Normalize licence number: trim leading/trailing whitespace, uppercase, preserve internal spaces.
 */
export function normalizeLicenceNumber(value: string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  
  const trimmed = value.trim();
  const upper = trimmed.toUpperCase();
  
  return upper === '' ? null : upper;
}
