/**
 * Shared Supabase PostgREST pagination & option-ranking helpers for Admin APIs.
 *
 * PostgREST silently caps unpaginated `.select()` calls at 1,000 rows (`max_rows`).
 * Always use `fetchAllRows` for unbounded tables (`answers`, `audit_logs`,
 * `session_entries`, `profiles`) so Admin reports, leaderboards, winners, and CSV
 * exports match the Player App's Postgres RPCs with zero truncation.
 */

export async function fetchAllRows<T>(
  buildQuery: (
    from: number,
    to: number
  ) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>,
  pageSize = 1000,
  maxRows = 250000
): Promise<T[]> {
  const all: T[] = [];
  for (let offset = 0; offset < maxRows; offset += pageSize) {
    const { data, error } = await buildQuery(offset, offset + pageSize - 1);
    if (error) {
      throw new Error(error.message);
    }
    const batch = data ?? [];
    all.push(...batch);
    if (batch.length < pageSize) {
      break;
    }
  }
  return all;
}

/**
 * Exact option tie-breaker matching Postgres RPC `recalculate_session_leaderboard`
 * and Player App `/api/game/session`:
 *   1. Selections count DESC
 *   2. Total response time ASC (when selections > 0; faster consensus wins ties)
 *   3. Original option position ASC
 *   4. Option ID ASC (deterministic fallback)
 */
export function compareOptionRank<T extends { id: string; position: number }>(
  a: T,
  b: T,
  getStats: (optionId: string) => { count: number; totalMs: number }
): number {
  const aStats = getStats(a.id);
  const bStats = getStats(b.id);
  if (bStats.count !== aStats.count) return bStats.count - aStats.count;
  if (aStats.count > 0) {
    const timeDiff = aStats.totalMs - bStats.totalMs;
    if (timeDiff !== 0) return timeDiff;
  }
  const posDiff = (a.position ?? 0) - (b.position ?? 0);
  if (posDiff !== 0) return posDiff;
  return a.id.localeCompare(b.id);
}
