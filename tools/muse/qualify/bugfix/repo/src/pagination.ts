// Pagination helpers for a list screen.

export function pageCount(total: number, perPage: number): number {
  if (perPage <= 0) throw new RangeError("perPage must be positive");
  return Math.floor(total / perPage);
}

export function pageSlice<T>(items: T[], page: number, perPage: number): T[] {
  const start = (page - 1) * perPage;
  return items.slice(start, start + perPage);
}
