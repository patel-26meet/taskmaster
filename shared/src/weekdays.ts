/**
 * Milliseconds between `from` and `to` that fall on Monday to Friday, local time of the machine; 0 when `from` is not
 * before `to`. It walks local midnights, so a day that is 23 or 25 hours long counts as it really was.
 */
export function weekdayMsBetween(from: number, to: number): number {
  let total = 0;
  let cursor = from;
  while (cursor < to) {
    const day = new Date(cursor);
    const next = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).getTime();
    const end = Math.min(next, to);
    const weekday = day.getDay();
    if (weekday !== 0 && weekday !== 6) total += end - cursor;
    cursor = end;
  }
  return total;
}
