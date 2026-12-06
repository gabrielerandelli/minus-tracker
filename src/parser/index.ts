import { Transaction, IncomeRow, Parser } from "../types.js";
import { ParseError } from "../errors.js";
import {
  lookupRate,
  getActiveSnapshot,
  RatesSnapshot,
} from "../rates/index.js";
import { WarningEntry, warningToEnglish } from "./warnings.js";
import { checkCsvValidity } from "./validity.js";
import { parseNumericField } from "./numeric.js";
import { isValidCalendarDate } from "./date-utils.js";
import {
  allocateWithholding,
  WithholdingJoinCandidate,
} from "./withholding-join.js";

const REQUIRED_COLUMNS = [
  "ISIN",
  "Quantity",
  "Price",
  "Date",
  "Local value",
  "Local value currency",
  "Transaction costs",
  "Transaction costs currency",
  "Product",
] as const;

// Income-row product keyword matching (case-insensitive substring match).
// Tax keywords are checked first because "DIVIDEND TAX" also contains "DIVIDEND".
const INCOME_KEYWORDS = ["DIVIDEND", "COUPON", "INTEREST", "CEDOLA"] as const;
const TAX_KEYWORDS = ["DIVIDEND TAX", "WITHHOLDING", "RITENUTA"] as const;

interface IncomeCandidate {
  isin: string;
  product: string;
  date: string;
  incomeType: "dividend" | "coupon";
  localValue: number;
  currency: string;
  row: number;
}

interface WithholdingCandidate {
  isin: string;
  date: string;
  currency: string;
  amount: number; // absolute value, in source currency
  row: number;
}

const DEGIRO_DATE_RE = /^(\d{2})-(\d{2})-(\d{4})$/;

/**
 * Convert a DEGIRO date "DD-MM-YYYY" to ISO format "YYYY-MM-DD", or `null`
 * if the cell is blank, not shaped like DD-MM-YYYY, or shaped right but not
 * a real calendar date (e.g. day 32, month 13, Feb 30). A blank cell used
 * to produce the literal string "undefined-undefined-" with no validation;
 * see date-utils.ts for why a shape-only check isn't enough either.
 */
function parseDate(ddmmyyyy: string): string | null {
  const match = DEGIRO_DATE_RE.exec(ddmmyyyy);
  if (!match) return null;
  const [, ddStr, mmStr, yyyyStr] = match;
  const dd = Number(ddStr);
  const mm = Number(mmStr);
  const yyyy = Number(yyyyStr);
  if (!isValidCalendarDate(yyyy, mm, dd)) return null;
  return `${yyyyStr}-${mmStr}-${ddStr}`;
}

/**
 * Parses a DEGIRO Transactions CSV export into normalised Transaction objects.
 *
 * Export from Activity → Transactions in the DEGIRO UI (not the Account Statement).
 * Supported currencies: EUR, USD, GBP, CHF. ECB historical rates are used for conversion.
 */
export class DEGIROParser implements Parser {
  private _warningEntries: WarningEntry[] = [];
  private _snapshot?: RatesSnapshot;
  private _incomeRows: IncomeRow[] = [];

  constructor(snapshot?: RatesSnapshot) {
    this._snapshot = snapshot;
  }

  /**
   * Parse a DEGIRO Transactions CSV export string.
   *
   * @param csv - Raw UTF-8 string from the DEGIRO Transactions export.
   * @returns Array of normalised Transaction objects. Empty if no data rows are found.
   * @throws {ParseError} code `"INVALID_CSV"` — malformed CSV or binary content.
   * @throws {ParseError} code `"MISSING_COLUMN"` (+ `columnName`) — required column absent.
   *
   * Rows with missing ISIN, unsupported currency, zero quantity, an invalid/malformed
   * `Date` (blank, not DD-MM-YYYY, or not a real calendar date), or no ECB rate within
   * 5 calendar days (see lookupRate's MAX_LOOKBACK_DAYS in src/rates/index.ts) are
   * skipped silently. Inspect `parser.warnings` for details.
   */
  parse(csv: string): Transaction[] {
    this._warningEntries = [];
    this._incomeRows = [];

    // Binary content (null bytes, a header row dense with control
    // characters, or content that doesn't parse as CSV at all) is not
    // valid CSV.
    const validity = checkCsvValidity(csv);
    if (!validity.valid) {
      throw new ParseError("INVALID_CSV");
    }
    const rows = validity.rows;

    // Build column-name → index map from the header row
    const header = rows[0];
    const colIndex: Record<string, number> = {};
    for (let i = 0; i < header.length; i++) {
      colIndex[header[i].trim()] = i;
    }

    // Validate that every required column is present
    for (const col of REQUIRED_COLUMNS) {
      if (colIndex[col] === undefined) {
        throw new ParseError("MISSING_COLUMN", col);
      }
    }

    // Resolve the rates snapshot once for the whole parse run
    const snapshot: RatesSnapshot = this._snapshot ?? getActiveSnapshot();

    const transactions: Transaction[] = [];
    const incomeCandidates: IncomeCandidate[] = [];
    const withholdingCandidates: WithholdingCandidate[] = [];

    for (let r = 1; r < rows.length; r++) {
      const row = rows[r];
      // 1-indexed row number: header = 1, first data row = 2
      const rowIndex = r + 1;

      // Skip completely empty rows (including the trailing empty line after a
      // final newline, and rows that are all whitespace)
      if (row.every((cell) => cell.trim() === "")) continue;

      const get = (col: string): string => (row[colIndex[col]] ?? "").trim();

      const isin = get("ISIN");
      const product = get("Product");
      const qtyStr = get("Quantity");
      const rawQty = parseNumericField(qtyStr);
      const qtyIsZeroOrBlank = qtyStr === "" || isNaN(rawQty) || rawQty === 0;

      // --- Income-row detection (Quantity == 0 or blank) ---
      if (qtyIsZeroOrBlank) {
        const upperProduct = product.toUpperCase();
        const isTaxKeyword = TAX_KEYWORDS.some((k) => upperProduct.includes(k));
        const isIncomeKeyword =
          !isTaxKeyword &&
          INCOME_KEYWORDS.some((k) => upperProduct.includes(k));

        if (isTaxKeyword || isIncomeKeyword) {
          const rawLocalValue = parseNumericField(get("Local value"));
          const localValue = isNaN(rawLocalValue) ? 0 : rawLocalValue;
          const rawDate = get("Date");
          const isoDate = parseDate(rawDate);

          if (isTaxKeyword && localValue < 0) {
            if (!isin) {
              this._warningEntries.push({
                code: "MISSING_ISIN_INCOME",
                row: rowIndex,
              });
              continue;
            }
            if (isoDate === null) {
              this._warningEntries.push({
                code: "INVALID_DATE_INCOME",
                row: rowIndex,
                value: rawDate,
              });
              continue;
            }
            withholdingCandidates.push({
              isin,
              date: isoDate,
              currency: get("Local value currency"),
              amount: Math.abs(localValue),
              row: rowIndex,
            });
            continue;
          }

          if (isIncomeKeyword && localValue > 0) {
            if (!isin) {
              this._warningEntries.push({
                code: "MISSING_ISIN_INCOME",
                row: rowIndex,
              });
              continue;
            }
            if (isoDate === null) {
              this._warningEntries.push({
                code: "INVALID_DATE_INCOME",
                row: rowIndex,
                value: rawDate,
              });
              continue;
            }
            const incomeType: "dividend" | "coupon" = upperProduct.includes(
              "DIVIDEND",
            )
              ? "dividend"
              : "coupon";
            incomeCandidates.push({
              isin,
              product,
              date: isoDate,
              incomeType,
              localValue,
              currency: get("Local value currency"),
              row: rowIndex,
            });
            continue;
          }
          // Keyword matched but sign doesn't match the expected direction —
          // fall through to standard transaction handling below.
        }
      }

      // --- ISIN ---
      if (!isin) {
        this._warningEntries.push({ code: "MISSING_ISIN", row: rowIndex });
        continue;
      }

      // --- Quantity ---
      if (isNaN(rawQty) || rawQty === 0) {
        this._warningEntries.push({ code: "QUANTITY_ZERO", row: rowIndex });
        continue;
      }

      const type: "BUY" | "SELL" = rawQty > 0 ? "BUY" : "SELL";
      const quantity = Math.abs(rawQty);

      // --- Date ---
      const rawDate = get("Date");
      const isoDate = parseDate(rawDate);
      if (isoDate === null) {
        this._warningEntries.push({
          code: "INVALID_DATE",
          row: rowIndex,
          value: rawDate,
        });
        continue;
      }

      // --- Currency & FX ---
      const currency = get("Local value currency");
      const rawTotalLocal = parseNumericField(get("Local value"));
      const totalLocal = isNaN(rawTotalLocal) ? 0 : rawTotalLocal;

      let totalEUR: number;
      let fxRate: number | undefined;

      if (currency === "EUR") {
        totalEUR = Math.abs(totalLocal);
        fxRate = undefined;
      } else {
        const rate = lookupRate(currency, isoDate, snapshot);
        if (rate === null) {
          if (snapshot[currency] === undefined) {
            this._warningEntries.push({
              code: "UNSUPPORTED_CURRENCY",
              row: rowIndex,
              currency,
            });
          } else {
            this._warningEntries.push({
              code: "NO_ECB_RATE",
              row: rowIndex,
              currency,
              date: isoDate,
            });
          }
          continue;
        }
        totalEUR = Math.abs(totalLocal) / rate;
        fxRate = rate;
      }

      // --- Fees (independent FX lookup, mirroring the Commission FX block
      // in IBKRParser.parseTradesRow for IBCommission/IBCommissionCurrency) ---
      const rawFees = parseNumericField(get("Transaction costs"));
      const feesCurrencyRaw = get("Transaction costs currency");

      let feesEUR: number;
      let feesFxRate: number | undefined;
      let feesCurrency: string | undefined;

      if (isNaN(rawFees) || rawFees === 0) {
        feesEUR = 0;
      } else {
        // A blank fee-currency cell is a data-quality gap in a secondary
        // field, not the same thing as a populated-but-unrecognized
        // currency code — don't discard an otherwise-valid trade over it.
        // Assume the fee is in the trade's own (already-resolved) currency
        // and flag the assumption instead of dropping the row.
        let effectiveFeesCurrency = feesCurrencyRaw;
        if (feesCurrencyRaw === "") {
          effectiveFeesCurrency = currency;
          this._warningEntries.push({
            code: "FEE_CURRENCY_ASSUMED",
            row: rowIndex,
            currency,
          });
        }

        if (effectiveFeesCurrency === "EUR") {
          feesEUR = Math.abs(rawFees);
        } else {
          const feeRate = lookupRate(effectiveFeesCurrency, isoDate, snapshot);
          if (feeRate === null) {
            if (snapshot[effectiveFeesCurrency] === undefined) {
              this._warningEntries.push({
                code: "UNSUPPORTED_CURRENCY",
                row: rowIndex,
                currency: effectiveFeesCurrency,
              });
            } else {
              this._warningEntries.push({
                code: "NO_ECB_RATE",
                row: rowIndex,
                currency: effectiveFeesCurrency,
                date: isoDate,
              });
            }
            continue;
          }
          feesEUR = Math.abs(rawFees) / feeRate;
          if (effectiveFeesCurrency !== currency) {
            feesFxRate = feeRate;
            feesCurrency = effectiveFeesCurrency;
          }
        }
      }

      // --- Remaining fields ---
      const pricePerUnit = parseNumericField(get("Price"));

      transactions.push({
        isin,
        product,
        date: isoDate,
        type,
        quantity,
        pricePerUnit,
        currency,
        totalLocal,
        totalEUR,
        feesEUR,
        fxRate,
        feesFxRate,
        feesCurrency,
        sourceRow: rowIndex,
      });
    }

    // --- Pair withholding candidates with income candidates by (ISIN, date, currency) ---
    // Order-independent: candidates were collected regardless of CSV row order.
    const withholdingByKey = new Map<
      string,
      { isin: string; date: string; currency: string; amount: number }
    >();
    for (const w of withholdingCandidates) {
      const key = `${w.isin}|${w.date}|${w.currency}`;
      const existing = withholdingByKey.get(key);
      withholdingByKey.set(key, {
        isin: w.isin,
        date: w.date,
        currency: w.currency,
        amount: (existing?.amount ?? 0) + w.amount,
      });
    }

    // FX-convert each withholding key's total to EUR up front so
    // allocateWithholding() can split purely in EUR, weighted by each income
    // candidate's EUR-converted grossAmount.
    const withholdingTotalsEUR = new Map<string, number>();
    for (const [key, w] of withholdingByKey) {
      if (w.currency === "EUR") {
        withholdingTotalsEUR.set(key, w.amount);
        continue;
      }
      const rate = lookupRate(w.currency, w.date, snapshot);
      if (rate !== null) {
        withholdingTotalsEUR.set(key, w.amount / rate);
      }
    }

    interface ConvertedIncome {
      candidate: IncomeCandidate;
      key: string;
      grossAmount: number;
      fxRate: number | undefined;
    }
    const convertedIncome: ConvertedIncome[] = [];

    for (const c of incomeCandidates) {
      const key = `${c.isin}|${c.date}|${c.currency}`;

      let grossAmount: number;
      let fxRate: number | undefined;

      if (c.currency === "EUR") {
        grossAmount = Math.abs(c.localValue);
        fxRate = undefined;
      } else {
        const rate = lookupRate(c.currency, c.date, snapshot);
        if (rate === null) {
          if (snapshot[c.currency] === undefined) {
            this._warningEntries.push({
              code: "UNSUPPORTED_CURRENCY",
              row: c.row,
              currency: c.currency,
            });
          } else {
            this._warningEntries.push({
              code: "NO_ECB_RATE",
              row: c.row,
              currency: c.currency,
              date: c.date,
            });
          }
          continue;
        }
        grossAmount = Math.abs(c.localValue) / rate;
        fxRate = rate;
      }

      convertedIncome.push({ candidate: c, key, grossAmount, fxRate });
    }

    const joinCandidates: WithholdingJoinCandidate[] = convertedIncome.map(
      (ci) => ({ key: ci.key, grossAmount: ci.grossAmount }),
    );
    const allocatedWithholding = allocateWithholding(
      joinCandidates,
      withholdingTotalsEUR,
    );

    const consumedKeys = new Set<string>();
    const incomeRows: IncomeRow[] = [];
    for (let i = 0; i < convertedIncome.length; i++) {
      const { candidate: c, key, grossAmount, fxRate } = convertedIncome[i];

      if (withholdingByKey.has(key)) consumedKeys.add(key);

      incomeRows.push({
        isin: c.isin,
        product: c.product,
        date: c.date,
        incomeType: c.incomeType,
        grossAmount,
        withholdingTax: allocatedWithholding[i],
        currency: c.currency,
        fxRate,
      });
    }

    // Orphan withholding candidates — no matching income row for (ISIN, date, currency)
    for (const [key, w] of withholdingByKey) {
      if (!consumedKeys.has(key)) {
        this._warningEntries.push({
          code: "ORPHAN_WITHHOLDING",
          isin: w.isin,
          date: w.date,
        });
      }
    }

    this._incomeRows = incomeRows;

    return transactions;
  }

  get warnings(): string[] {
    return this._warningEntries.map(warningToEnglish);
  }

  get warningEntries(): WarningEntry[] {
    return this._warningEntries;
  }

  get incomeRows(): IncomeRow[] {
    return this._incomeRows;
  }
}
