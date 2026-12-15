/**
 * A venue or an age the parent can read. "." and "()" are empty, so a line
 * omits them instead of printing "at ." or "()".
 */
export function presentLabel(value: string | null | undefined): string | null {
  const text = value?.trim() ?? '';
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  return text;
}
