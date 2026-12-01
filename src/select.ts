/**
 * Newest N entries in newest-first order. Message logs are chronological, so
 * this is a tail slice followed by a reverse; callers never need the full list.
 */
export function newestMessages<T>(messages: readonly T[], limit: number): T[] {
  const count = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0
  if (!count) return []
  return messages.slice(-count).reverse()
}

/** True when there are entries older than the newest `limit` (i.e. not shown). */
export function hasMore<T>(messages: readonly T[], limit: number): boolean {
  const count = Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : 0
  return messages.length > count
}
