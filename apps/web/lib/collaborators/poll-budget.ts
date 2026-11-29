import { COLLAB_DAILY_REQUESTS } from './refresh';
const KEY = 'tsubaki:collaborator-polls:v1';
interface Budget {
  day: number;
  count: number;
}
let fallback: Budget = { day: -1, count: 0 };
/** Synchronous reservation, shared across watch navigations in this tab.
 * Storage failure uses an in-memory bound; it never disables the limit. */
export function reserveCollabPoll(
  storage: Pick<Storage, 'getItem' | 'setItem'> | null,
  now = Date.now(),
): boolean {
  const day = Math.floor(now / 86_400_000);
  let budget = fallback;
  try {
    const parsed = JSON.parse(storage?.getItem(KEY) ?? 'null') as Budget | null;
    if (
      parsed?.day === day &&
      Number.isInteger(parsed.count) &&
      parsed.count >= 0
    )
      budget = parsed;
  } catch {
    /* private/storage-disabled tab */
  }
  const count = budget.day === day ? budget.count : 0;
  if (count >= COLLAB_DAILY_REQUESTS) return false;
  fallback = { day, count: count + 1 };
  try {
    storage?.setItem(KEY, JSON.stringify(fallback));
  } catch {
    /* retain memory bound */
  }
  return true;
}
