export function parsePendingCount(value: string): number {
  return value.trim() ? Number(value) : NaN;
}
