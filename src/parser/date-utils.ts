/**
 * Shared calendar-date validation used by both parsers' date-conversion
 * helpers (DEGIROParser's `parseDate()` and IBKRParser's `ibkrDate()`).
 *
 * `Transaction.date`/`IncomeRow.date` are documented in src/types.ts as
 * `string; // ISO date YYYY-MM-DD`, and `Calculator.calculateGains()`
 * (src/calculator/index.ts) relies on that contract by deriving the tax
 * year via `parseInt(date.slice(0, 4), 10)`. A date string that is merely
 * shaped right (right number of digits, dashes in the right places) but
 * not a real calendar date — day 32, month 13, Feb 30 — would still produce
 * a `parseInt`-able year and so would NOT be caught by that downstream
 * check; it would silently produce a wrong tax year instead of the
 * NaN-poisoning failure a blank/garbage cell produces. Both call sites
 * therefore validate the (year, month, day) triple here, after confirming
 * the cell's shape with their own format-specific regex, rather than
 * trusting any digit string that merely has the right number of digits.
 */
export function isValidCalendarDate(y: number, m: number, d: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) {
    return false;
  }
  // Round-trip through Date.UTC: an out-of-range day/month (e.g. day 32,
  // Feb 30, month 13) rolls over into the next day/month/year instead of
  // throwing, so comparing the constructed date's own fields back against
  // the inputs is what actually catches the overflow.
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === m - 1 &&
    date.getUTCDate() === d
  );
}
