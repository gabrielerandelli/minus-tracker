import { describe, it, expect } from "vitest";
import { DEGIROParser } from "../src/parser/index.js";
import { IBKRParser } from "../src/parser/ibkr.js";
import { Calculator } from "../src/calculator/index.js";

/**
 * Regression: `src/types.ts` documents `Transaction.date`/`IncomeRow.date`
 * as `string; // ISO date YYYY-MM-DD` — a load-bearing invariant, since
 * `Calculator.calculateGains()` (src/calculator/index.ts) infers the tax
 * year via `parseInt(t.date.slice(0, 4), 10)` on every SELL transaction's
 * date, and scopes the final report via
 * `parseInt(lot.sellDate.slice(0, 4), 10) === taxYear`.
 *
 * Both parsers' date-conversion helpers built this string with NO
 * validation:
 *   - DEGIROParser's `parseDate()` did
 *     `const [dd, mm, yyyy] = ddmmyyyy.split("-"); return \`${yyyy}-${mm}-${dd}\`;`
 *     — a blank "Date" cell produced the literal string "undefined-undefined-".
 *   - IBKRParser's `ibkrDate()` did
 *     `return \`${yyyymmdd.slice(0,4)}-${yyyymmdd.slice(4,6)}-${yyyymmdd.slice(6,8)}\`;`
 *     — a blank "TradeDate"/"Date" cell produced the literal string "--".
 *
 * Compare this to how the same parsers already treat a blank ISIN (a
 * dedicated `MISSING_ISIN` warning, row skipped — never kept with a
 * corrupted ISIN). Blank/malformed Date/TradeDate got no equivalent
 * treatment: the garbage string flowed straight into `Transaction.date` /
 * `IncomeRow.date`.
 *
 * Confirmed real-world impact: an IBKR Trades section with a BUY and SELL
 * of the same ISIN, both with a BLANK TradeDate cell, produced
 * `date: "--"` on both transactions. `Calculator.calculateGains()` then
 * parsed "--".slice(0,4) as `taxYear = NaN`, and since `NaN === NaN` is
 * always `false` in JS, the tax-year scoping filter
 * (`parseInt(lot.sellDate.slice(0,4), 10) === taxYear`) silently dropped
 * EVERY lot — a real BUY@100/SELL@150 = 500 EUR gain vanished with no
 * error and no warning. Critically, this isn't scoped to just the
 * malformed row: because `taxYear` is inferred globally from every SELL
 * transaction's date, ONE malformed-date row can silently zero out an
 * entire report that also contains otherwise-valid, unrelated trades.
 *
 * Fix: `parseDate()` (DEGIRO) and `ibkrDate()` (IBKR) now validate the raw
 * cell's shape and, via `isValidCalendarDate()` in
 * src/parser/date-utils.ts, that it round-trips through a real calendar
 * date — returning `null` instead of a garbage string for anything that
 * doesn't. Every call site skips the row with a new `INVALID_DATE` (or,
 * for DEGIRO's section-less income/withholding candidate rows,
 * `INVALID_DATE_INCOME`) warning instead of letting the bad string reach
 * `Transaction.date`/`IncomeRow.date`.
 */

const IBKR_TRADES_HEADER =
  "Trades,Header,DataDiscriminator,AssetCategory,ISIN,Symbol,Description,TradeDate,Buy/Sell,Quantity,TradePrice,CurrencyPrimary,IBCommission,IBCommissionCurrency";

const DEGIRO_HEADER =
  "Date,Time,Product,ISIN,Exchange,Execution centre,Quantity,Price,Local value,Local value currency,Value,Value currency,Exchange rate,Transaction costs,Transaction costs currency,Total,Total currency,Order ID";

describe("regression: IBKR blank TradeDate no longer NaN-poisons taxYear and zeroes the report", () => {
  // Exact reproduction from the bug report: BUY + SELL of the same ISIN,
  // both with a blank TradeDate cell.
  const csv = [
    IBKR_TRADES_HEADER,
    "Trades,Data,Order,STK,US0378331005,AAPL,Apple Inc,,BUY,10,100,EUR,0,EUR",
    "Trades,Data,Order,STK,US0378331005,AAPL,Apple Inc,,SELL,10,150,EUR,0,EUR",
  ].join("\n");

  it("skips both rows instead of producing date: '--'", () => {
    const parser = new IBKRParser();
    const transactions = parser.parse(csv);
    expect(transactions).toHaveLength(0);
    expect(transactions.some((t) => t.date === "--")).toBe(false);
  });

  it("pushes an INVALID_DATE warning for each malformed row, naming the Trades section and row", () => {
    const parser = new IBKRParser();
    parser.parse(csv);
    expect(
      parser.warningEntries.filter((w) => w.code === "INVALID_DATE"),
    ).toHaveLength(2);
    expect(parser.warnings).toContain('Trades row 1: invalid date "" — skipped');
    expect(parser.warnings).toContain('Trades row 2: invalid date "" — skipped');
  });

  it("does not report a NaN taxYear or a fabricated zero-everything report", () => {
    const parser = new IBKRParser();
    const transactions = parser.parse(csv);
    const report = new Calculator(transactions).calculateGains("FIFO");
    expect(Number.isNaN(report.taxYear)).toBe(false);
    expect(report.lots).toHaveLength(0);
    expect(report.plusvalenze).toBe(0);
    expect(report.minusvalenze).toBe(0);
  });

  it("a malformed-date pair does NOT zero out an otherwise-valid, unrelated BUY/SELL pair in the same file", () => {
    const mixedCsv = [
      IBKR_TRADES_HEADER,
      // Good pair: valid dates, real 500 EUR gain.
      "Trades,Data,Order,STK,US0378331005,AAPL,Apple Inc,20240102,BUY,10,100,EUR,0,EUR",
      "Trades,Data,Order,STK,US0378331005,AAPL,Apple Inc,20240201,SELL,10,150,EUR,0,EUR",
      // Bad pair: same shape as the bug report, but a different ISIN.
      "Trades,Data,Order,STK,US5949181045,MSFT,Microsoft Corp,,BUY,5,200,EUR,0,EUR",
      "Trades,Data,Order,STK,US5949181045,MSFT,Microsoft Corp,,SELL,5,250,EUR,0,EUR",
    ].join("\n");

    const parser = new IBKRParser();
    const transactions = parser.parse(mixedCsv);
    // Only the well-formed pair survives.
    expect(transactions).toHaveLength(2);
    expect(transactions.every((t) => t.isin === "US0378331005")).toBe(true);

    const report = new Calculator(transactions).calculateGains("FIFO");
    expect(report.taxYear).toBe(2024);
    expect(report.lots).toHaveLength(1);
    expect(report.plusvalenze).toBeCloseTo(500, 6);
    expect(report.minusvalenze).toBe(0);
  });
});

describe("regression: DEGIRO blank Date on a transaction row is skipped, not kept as 'undefined-undefined-'", () => {
  const csv = [
    DEGIRO_HEADER,
    ",09:05,Apple Inc,US0378331005,XNAS,XNAS,10,100.00,-1000.00,EUR,-1000.00,EUR,1,0.00,EUR,-1000.00,EUR,ord-1",
  ].join("\n");

  it("produces no transactions and no 'undefined-undefined-' date", () => {
    const parser = new DEGIROParser();
    const transactions = parser.parse(csv);
    expect(transactions).toHaveLength(0);
    expect(transactions.some((t) => t.date.includes("undefined"))).toBe(false);
  });

  it('pushes an INVALID_DATE warning: Row 2: invalid date "" — skipped', () => {
    const parser = new DEGIROParser();
    parser.parse(csv);
    expect(parser.warnings).toContain('Row 2: invalid date "" — skipped');
    expect(
      parser.warningEntries.some(
        (w) => w.code === "INVALID_DATE" && w.row === 2,
      ),
    ).toBe(true);
  });
});

describe("regression: DEGIRO blank Date on an income/withholding candidate row is skipped with INVALID_DATE_INCOME", () => {
  it("a zero-quantity DIVIDEND row with a blank Date produces no IncomeRow and a dedicated warning", () => {
    const csv = [
      DEGIRO_HEADER,
      "14-01-2024,09:05,Apple Inc,US0378331005,XNAS,XNAS,10,100.00,-1000.00,EUR,-1000.00,EUR,1,0.00,EUR,-1000.00,EUR,ord-1",
      ",00:00,DIVIDEND Apple Inc,US0378331005,,,0,,35.00,EUR,35.00,EUR,1,0.00,EUR,35.00,EUR,",
    ].join("\n");

    const parser = new DEGIROParser();
    parser.parse(csv);
    expect(parser.incomeRows).toHaveLength(0);
    expect(
      parser.warningEntries.some(
        (w) => w.code === "INVALID_DATE_INCOME" && w.row === 3,
      ),
    ).toBe(true);
    expect(parser.warnings).toContain('Row 3: invalid date "" on income row — skipped');
  });

  it("a zero-quantity DIVIDEND TAX (withholding) row with a blank Date is also skipped with INVALID_DATE_INCOME", () => {
    const csv = [
      DEGIRO_HEADER,
      "14-01-2024,09:05,Apple Inc,US0378331005,XNAS,XNAS,10,100.00,-1000.00,EUR,-1000.00,EUR,1,0.00,EUR,-1000.00,EUR,ord-1",
      ",00:00,DIVIDEND TAX Apple Inc,US0378331005,,,0,,-5.00,EUR,-5.00,EUR,1,0.00,EUR,-5.00,EUR,",
    ].join("\n");

    const parser = new DEGIROParser();
    parser.parse(csv);
    expect(
      parser.warningEntries.some((w) => w.code === "INVALID_DATE_INCOME"),
    ).toBe(true);
  });
});

describe("regression: IBKR blank Date on Dividends/Withholding Tax/Interest sections is skipped with INVALID_DATE", () => {
  const TRADES_ROW =
    "Trades,Data,Order,STK,IE00BK5BQT80,VWCE,VANGUARD FTSE ALL-WORLD,20240102,BUY,5,95.00,EUR,-1.00,EUR";

  it("Dividends row with blank Date produces no IncomeRow and an INVALID_DATE warning naming the Dividends section", () => {
    const csv = [
      "Dividends,Header,CurrencyPrimary,ISIN,Symbol,Date,Description,Amount",
      "Dividends,Data,EUR,US0378331005,AAPL,,APPLE INC CASH DIVIDEND,2.40",
      IBKR_TRADES_HEADER,
      TRADES_ROW,
    ].join("\n");

    const parser = new IBKRParser();
    parser.parse(csv);
    expect(parser.incomeRows).toHaveLength(0);
    expect(
      parser.warningEntries.some(
        (w) => w.code === "INVALID_DATE" && "section" in w && w.section === "Dividends",
      ),
    ).toBe(true);
  });

  it("Interest row with blank Date produces no IncomeRow and an INVALID_DATE warning naming the Interest section", () => {
    const csv = [
      "Interest,Header,CurrencyPrimary,ISIN,Symbol,Date,Description,Amount,Type",
      "Interest,Data,EUR,US0378331005,AAPL,,BOND INTEREST,10.00,Bond",
      IBKR_TRADES_HEADER,
      TRADES_ROW,
    ].join("\n");

    const parser = new IBKRParser();
    parser.parse(csv);
    expect(parser.incomeRows).toHaveLength(0);
    expect(
      parser.warningEntries.some(
        (w) => w.code === "INVALID_DATE" && "section" in w && w.section === "Interest",
      ),
    ).toBe(true);
  });

  it("Withholding Tax row with blank Date is dropped (not silently matched by a corrupted key) with an INVALID_DATE warning", () => {
    const csv = [
      "Dividends,Header,CurrencyPrimary,ISIN,Symbol,Date,Description,Amount",
      "Dividends,Data,EUR,US0378331005,AAPL,20240315,APPLE INC CASH DIVIDEND,10.00",
      "Withholding Tax,Header,CurrencyPrimary,ISIN,Symbol,Date,Description,Amount",
      "Withholding Tax,Data,EUR,US0378331005,AAPL,,APPLE INC CASH DIVIDEND - TAX,-1.50",
      IBKR_TRADES_HEADER,
      TRADES_ROW,
    ].join("\n");

    const parser = new IBKRParser();
    parser.parse(csv);
    expect(parser.incomeRows).toHaveLength(1);
    // No withholding was joined in — the malformed row was dropped outright,
    // not silently matched despite its corrupted date.
    expect(parser.incomeRows[0].withholdingTax).toBe(0);
    expect(
      parser.warningEntries.some(
        (w) =>
          w.code === "INVALID_DATE" &&
          "section" in w &&
          w.section === "Withholding Tax",
      ),
    ).toBe(true);
  });
});

describe("regression guard: non-blank but malformed/calendar-invalid dates are rejected too (consistent with blank-cell handling)", () => {
  it("DEGIRO: a Date that isn't DD-MM-YYYY shaped (e.g. ISO-ordered) is rejected", () => {
    const csv = [
      DEGIRO_HEADER,
      "2024-01-14,09:05,Apple Inc,US0378331005,XNAS,XNAS,10,100.00,-1000.00,EUR,-1000.00,EUR,1,0.00,EUR,-1000.00,EUR,ord-1",
    ].join("\n");
    const parser = new DEGIROParser();
    const transactions = parser.parse(csv);
    expect(transactions).toHaveLength(0);
    expect(
      parser.warningEntries.some((w) => w.code === "INVALID_DATE"),
    ).toBe(true);
  });

  it("DEGIRO: a calendar-invalid date (31-02-2024 — February has no 31st) is rejected, not accepted as a garbage ISO string", () => {
    const csv = [
      DEGIRO_HEADER,
      "31-02-2024,09:05,Apple Inc,US0378331005,XNAS,XNAS,10,100.00,-1000.00,EUR,-1000.00,EUR,1,0.00,EUR,-1000.00,EUR,ord-1",
    ].join("\n");
    const parser = new DEGIROParser();
    const transactions = parser.parse(csv);
    expect(transactions).toHaveLength(0);
    expect(
      parser.warningEntries.some((w) => w.code === "INVALID_DATE"),
    ).toBe(true);
  });

  it("DEGIRO: a leap-year-invalid date (29-02-2023 — 2023 is not a leap year) is rejected", () => {
    const csv = [
      DEGIRO_HEADER,
      "29-02-2023,09:05,Apple Inc,US0378331005,XNAS,XNAS,10,100.00,-1000.00,EUR,-1000.00,EUR,1,0.00,EUR,-1000.00,EUR,ord-1",
    ].join("\n");
    const parser = new DEGIROParser();
    const transactions = parser.parse(csv);
    expect(transactions).toHaveLength(0);
    expect(
      parser.warningEntries.some((w) => w.code === "INVALID_DATE"),
    ).toBe(true);
  });

  it("DEGIRO: a real leap day (29-02-2024 — 2024 IS a leap year) is accepted", () => {
    const csv = [
      DEGIRO_HEADER,
      "29-02-2024,09:05,Apple Inc,US0378331005,XNAS,XNAS,10,100.00,-1000.00,EUR,-1000.00,EUR,1,0.00,EUR,-1000.00,EUR,ord-1",
    ].join("\n");
    const parser = new DEGIROParser();
    const transactions = parser.parse(csv);
    expect(transactions).toHaveLength(1);
    expect(transactions[0].date).toBe("2024-02-29");
    expect(parser.warningEntries.some((w) => w.code === "INVALID_DATE")).toBe(
      false,
    );
  });

  it("IBKR: a TradeDate that isn't 8 digits (e.g. dashed ISO) is rejected", () => {
    const csv = [
      IBKR_TRADES_HEADER,
      "Trades,Data,Order,STK,US0378331005,AAPL,Apple Inc,2024-01-02,BUY,10,100,EUR,0,EUR",
    ].join("\n");
    const parser = new IBKRParser();
    const transactions = parser.parse(csv);
    expect(transactions).toHaveLength(0);
    expect(
      parser.warningEntries.some((w) => w.code === "INVALID_DATE"),
    ).toBe(true);
  });

  it("IBKR: a calendar-invalid TradeDate (month 13) is rejected, not accepted as a garbage ISO string", () => {
    const csv = [
      IBKR_TRADES_HEADER,
      "Trades,Data,Order,STK,US0378331005,AAPL,Apple Inc,20241301,BUY,10,100,EUR,0,EUR",
    ].join("\n");
    const parser = new IBKRParser();
    const transactions = parser.parse(csv);
    expect(transactions).toHaveLength(0);
    expect(
      parser.warningEntries.some((w) => w.code === "INVALID_DATE"),
    ).toBe(true);
  });

  it("IBKR: a calendar-invalid TradeDate (Feb 30) is rejected", () => {
    const csv = [
      IBKR_TRADES_HEADER,
      "Trades,Data,Order,STK,US0378331005,AAPL,Apple Inc,20240230,BUY,10,100,EUR,0,EUR",
    ].join("\n");
    const parser = new IBKRParser();
    const transactions = parser.parse(csv);
    expect(transactions).toHaveLength(0);
    expect(
      parser.warningEntries.some((w) => w.code === "INVALID_DATE"),
    ).toBe(true);
  });

  it("IBKR: a real leap day TradeDate (20240229) is accepted", () => {
    const csv = [
      IBKR_TRADES_HEADER,
      "Trades,Data,Order,STK,US0378331005,AAPL,Apple Inc,20240229,BUY,10,100,EUR,0,EUR",
    ].join("\n");
    const parser = new IBKRParser();
    const transactions = parser.parse(csv);
    expect(transactions).toHaveLength(1);
    expect(transactions[0].date).toBe("2024-02-29");
    expect(parser.warningEntries.some((w) => w.code === "INVALID_DATE")).toBe(
      false,
    );
  });
});
