import type {
  Transaction,
  MatchedLot,
  GainsReport,
  LotMethod,
  CalculatorOptions,
  AssetClass,
  BucketAReport,
  BucketBReport,
  CarryForwardEntry,
} from "../types.js";
import { CalculationError } from "../errors.js";
import { isCarryForwardEligible } from "../carry-forward.js";
import {
  buildQuadroRT,
  buildQuadroRM,
  buildDichiarazioneReport,
} from "../dichiarazione/engine.js";

interface Lot {
  date: string;
  quantity: number;
  pricePerUnitEUR: number;
  feesEUR: number;
  originalQty: number;
  fxRate?: number;
}

// Rounds to the cent using true half-up (ties round away from zero), as required by Italian
// tax convention. The naive `Math.round(Math.abs(x) * 100) / 100` is unsound: IEEE-754 double
// arithmetic on x (e.g. summing a price with a proportionally-allocated fee) routinely produces
// a value that lands a hair below the true decimal tie — a true 45.865 can compute as
// 45.864999999999995 — and multiplying that by 100 carries the noise straight into Math.round,
// which then silently rounds DOWN instead of UP. This happens often in ordinary fee-allocation
// arithmetic (partial-lot sells), not just in contrived inputs.
//
// Fix: never multiply the (already noisy) value by 100 again right before rounding. Instead,
// render it through `toFixed(8)` — which performs IEEE-754-correct decimal rendering of the
// actual double, not a further lossy float multiplication — and decide the half-up tie purely
// from the resulting decimal *string*. 8 decimal places mirrors QUANTITY_DECIMALS below: real
// broker inputs (prices, fees, fx rates) never carry more precision than that, so anything
// beyond the 8th decimal digit is pure FP noise from prior arithmetic, never a genuine,
// intentional value this function needs to distinguish from an exact tie.
//
// IMPORTANT: this function is duplicated verbatim in src/dichiarazione/engine.ts. The two
// copies must never drift — fix both together.
function roundHalfUp(x: number): number {
  if (!Number.isFinite(x)) return x;
  if (x === 0) return 0;
  if (Math.abs(x) >= 1e15) {
    // Astronomically large amounts are outside toFixed's fixed-notation range and outside
    // any realistic tax amount; fall back to the plain approach rather than risk the
    // exponential-notation string toFixed would otherwise return.
    return (Math.sign(x) * Math.round(Math.abs(x) * 100)) / 100;
  }
  const sign = x < 0 ? -1 : 1;
  const [intPart, fracPartRaw] = Math.abs(x).toFixed(8).split(".");
  const fracPart = (fracPartRaw ?? "").padEnd(8, "0");
  let cents = Number(fracPart.slice(0, 2));
  const remainder = fracPart.slice(2); // always 6 digits — safe to compare lexically
  let whole = BigInt(intPart);
  if (remainder >= "500000") {
    cents += 1;
    if (cents === 100) {
      cents = 0;
      whole += 1n;
    }
  }
  return sign * (Number(whole) + cents / 100);
}

// Absorbs floating-point residue from repeated lot-quantity subtraction (e.g. 2.22e-17);
// real quantity mismatches between BUYs and SELLs are always many orders of magnitude larger.
const QUANTITY_EPSILON = 1e-9;

// Real fractional-share trading precision from brokers (DEGIRO, IBKR) tops out at 8 decimal
// places, while floating-point noise from a single JS subtraction is ~1e-15 to 1e-17 — many
// orders of magnitude finer. Snapping every matched/remaining/open-lot quantity to
// QUANTITY_DECIMALS places after each arithmetic step (rather than only zeroing near-zero
// residue) keeps that noise from ever being *carried forward* into the next lot-matching
// iteration — where Math.min(lot.quantity, remainingSellQty) would otherwise copy a noisy
// value like 0.19999999999999998 verbatim into a matched lot's `quantity` — while still
// leaving real quantity mismatches (which are always orders of magnitude larger than 1e-8)
// fully distinguishable, so genuine oversells are still rejected.
const QUANTITY_DECIMALS = 8;
const QUANTITY_SCALE = 10 ** QUANTITY_DECIMALS;

function roundQty(x: number): number {
  if (Math.abs(x) < QUANTITY_EPSILON) return 0;
  return Math.round(x * QUANTITY_SCALE) / QUANTITY_SCALE;
}

// Absorbs genuine broker-rounding residue once open lots are exhausted, distinct from
// QUANTITY_EPSILON's pure-FP-noise role above. Real brokers (DEGIRO, IBKR) export fractional
// quantities already rounded to QUANTITY_DECIMALS (8dp); building a position out of several such
// BUYs and then closing it with a single round-number SELL (e.g. three 0.33333333 BUYs, summing
// to 0.99999999, closed by a "-1.00000000" SELL) can leave a residual of up to a few times
// 10^-8 — one order of magnitude coarser than QUANTITY_EPSILON, which is too fine to catch it.
// This tolerance is applied ONLY at the point where lots are exhausted and remainingSellQty is
// still positive (never inside the per-lot matchedQty math above), so it can never mask a
// mismatch against an open lot — only a residual left after every open lot has already been
// fully consumed. 5e-8 comfortably covers that broker-rounding residual while remaining ~5-6
// orders of magnitude below any genuine oversell (e.g. 0.01 shares), which must still throw.
const SELL_CLOSE_TOLERANCE = 5 * 10 ** -QUANTITY_DECIMALS;

// SELL_CLOSE_TOLERANCE above was derived from a *3-lot* example and does not scale with the
// number of lots consumed by a single SELL. Each independently-8dp-rounded BUY lot contributes
// up to 0.5 * 10^-QUANTITY_DECIMALS of its own worst-case rounding error, so the worst-case
// *cumulative* residual across N lots consumed by one SELL grows roughly linearly with N (e.g.
// N=107 lots of a repeating fraction like 1/107 can leave a residual of ~4.7e-7 — about 9.4x the
// fixed 5e-8 tolerance above). This is realistic: DEGIRO/IBKR recurring fractional-investment
// plans can place 100+ small BUYs on one ISIN over a few months.
//
// SELL_CLOSE_TOLERANCE_PER_LOT scales the exhaustion tolerance with the number of lots actually
// consumed while matching *this* SELL (see lotsConsumedThisSell below). The result is floored at
// SELL_CLOSE_TOLERANCE (so the original few-lot behavior is unaffected or only strengthened) and
// capped at SELL_CLOSE_TOLERANCE_CEILING, which stays several orders of magnitude below any
// genuine oversell (e.g. 0.01 shares, per the "genuine insufficient-open-lots still throws"
// regression test) — an oversell can never be masked, no matter how many lots a SELL consumed.
const SELL_CLOSE_TOLERANCE_PER_LOT = 5 * 10 ** -(QUANTITY_DECIMALS + 1);

// SELL_CLOSE_TOLERANCE_CEILING was originally a fixed 1e-6 (10^-(QUANTITY_DECIMALS - 2)), picked
// to comfortably clear the N=107 case above. But a *fixed* ceiling stops scaling with
// lotsConsumedThisSell once lotsConsumedThisSell * SELL_CLOSE_TOLERANCE_PER_LOT exceeds it — at
// 5e-9/lot that saturates at just 200 lots (1e-6 / 5e-9) — and real recurring/fractional
// investment plans routinely exceed that: weekly contributions over 6 years is already ~312 lots;
// daily contributions over a few years easily reaches 1,000+. A confirmed repro (three
// 0.33333333-rounded BUYs closed by a round SELL, scaled up to N lots) throws a spurious
// NO_OPEN_LOTS at N=305 under the old fixed ceiling even though the position is, for all
// real-world purposes, fully and correctly closed — see the N=305/N=2000 regression tests below.
//
// The ceiling instead needs to be a closed-form function of "how many lots could a single real
// SELL plausibly ever consume", not a constant tuned to just clear the latest known failing case.
// MAX_REALISTIC_LOTS_PER_SELL is deliberately generous by that measure: no real recurring-
// investment product on DEGIRO/IBKR buys more often than daily, so even 40 years of DAILY BUYs on
// one ISIN (40 * 366, using 366 to conservatively account for leap years) is ~14,640 lots —
// several multiples of any realistic human investing horizon at the most aggressive realistic
// cadence. Scaling the ceiling to that many lots at SELL_CLOSE_TOLERANCE_PER_LOT each gives a
// ceiling of ~7.32e-5 — still ~137x below the smallest amount this codebase treats as a genuine
// oversell (0.01 shares = 1e-2, per the "genuine insufficient-open-lots still throws" regression
// test), so a real data error can never be masked: a single runaway/corrupt SELL would have to
// simultaneously (a) be preceded by an unrealistic number of open lots for one ISIN *and*
// (b) leave a residual entirely explained by ≤0.5e-8-per-lot BUY-side rounding, which no
// real-world oversell (always many orders of magnitude larger) will ever satisfy.
const MAX_REALISTIC_LOTS_PER_SELL = 40 * 366; // ~14,640: 40 years of daily contributions
const SELL_CLOSE_TOLERANCE_CEILING =
  MAX_REALISTIC_LOTS_PER_SELL * SELL_CLOSE_TOLERANCE_PER_LOT; // ~7.32e-5

// Most-frequent-year fallback, used only when there are no SELL transactions
// at all to infer from (see inferTaxYear below, and TC-176 scenario (b)).
// Pre-v0.11.2 inference logic, unchanged.
function inferYearFromAllDates(transactions: Transaction[]): number {
  const counts: Record<string, number> = {};
  for (const t of transactions) {
    const y = t.date.slice(0, 4);
    counts[y] = (counts[y] ?? 0) + 1;
  }
  const years = Object.keys(counts);
  if (years.length === 0) return new Date().getFullYear();
  return parseInt(years.reduce((a, b) => (counts[a] >= counts[b] ? a : b)));
}

// v0.11.2 — tax-year inference/scoping.
//
// An explicit `explicitTaxYear` (CalculatorOptions.taxYear) is authoritative:
// it short-circuits inference entirely, so it can scope a report to a year
// with zero matching SELLs (TC-174) or to one year of an otherwise-ambiguous
// multi-year SELL spread (TC-171) without ever consulting SELL dates.
//
// Absent that, inference counts SELL dates only (TC-176) — a BUY-only year
// spread (an ordinary "bought last year, sold this year" trade, or a merged
// multi-file BUY history) never triggers ambiguity (TC-173). Only when SELLs
// themselves span more than one calendar year is the input truly ambiguous,
// and that's a hard error rather than a blended report (TC-172).
function inferTaxYear(
  transactions: Transaction[],
  explicitTaxYear?: number,
): number {
  if (explicitTaxYear !== undefined) return explicitTaxYear;

  const sellYears = new Set<number>();
  for (const t of transactions) {
    if (t.type === "SELL") sellYears.add(parseInt(t.date.slice(0, 4), 10));
  }

  if (sellYears.size === 0) return inferYearFromAllDates(transactions);
  if (sellYears.size === 1) return [...sellYears][0]!;

  throw new CalculationError(
    "AMBIGUOUS_TAX_YEAR",
    [...sellYears].sort((a, b) => a - b),
  );
}

/**
 * Computes Italian capital gains and losses from a list of parsed transactions.
 *
 * Uses LIFO or FIFO lot matching and converts all amounts to EUR via ECB rates.
 */
export class Calculator {
  private readonly _transactions: Transaction[];
  private readonly _parseWarnings: string[];
  private readonly _options: CalculatorOptions;

  constructor(
    transactions: Transaction[],
    parseWarnings?: string[],
    options?: CalculatorOptions,
  ) {
    this._transactions = transactions;
    this._parseWarnings = parseWarnings ?? [];
    this._options = options ?? {};
  }

  /**
   * Run LIFO or FIFO lot-matching over the transaction list.
   *
   * @param method - `"LIFO"` or `"FIFO"`.
   * @returns GainsReport with `plusvalenze`, `minusvalenze`, `netResult`, per-lot breakdown,
   *          ECB rates used, and any accumulated warnings.
   * @throws {CalculationError} `.code === "NO_OPEN_LOTS"` when a SELL has no matching open
   *         buy lots (`error.isin`/`error.date` identify the transaction), or
   *         `.code === "AMBIGUOUS_TAX_YEAR"` when `options.taxYear` is omitted and SELL
   *         transactions span more than one calendar year (`error.years`, ascending), or
   *         `.code === "INVALID_TAX_RATE"` when `options.classification` assigns a Bucket
   *         A ("A") gain entry a `taxRate` other than exactly `0.26` or `0.125`
   *         (`error.isin`/`error.taxRate` identify the offending entry) — Italian tax law
   *         recognizes only these two rates for redditi di capitale, and any other value
   *         would otherwise be silently dropped from the Quadro RM tax-filing export, or
   *         `.code === "INVALID_QUANTITY"` when a BUY or SELL transaction has a
   *         non-positive `quantity` (`error.isin`/`error.date`/`error.quantity`/
   *         `error.transactionType` identify the offending transaction) — `quantity` is
   *         documented as always positive (see `Transaction` in `src/types.ts`), and a
   *         non-positive value would otherwise silently drop the transaction (SELL) or
   *         corrupt later lot matching (BUY) with no diagnostic trail.
   */
  calculateGains(method: LotMethod): GainsReport {
    const warnings: string[] = [...this._parseWarnings];

    // 1. Sort ascending by date; BUY before SELL on same date
    const sorted = [...this._transactions].sort((a, b) => {
      if (a.date < b.date) return -1;
      if (a.date > b.date) return 1;
      // Same date: BUY before SELL
      if (a.type === "BUY" && b.type === "SELL") return -1;
      if (a.type === "SELL" && b.type === "BUY") return 1;
      return 0;
    });

    // 2. Tax year inference/scoping. options.taxYear, when given, is
    // authoritative (see inferTaxYear); otherwise this may throw
    // CalculationError("AMBIGUOUS_TAX_YEAR") if SELLs span multiple years.
    const taxYear = inferTaxYear(sorted, this._options.taxYear);

    // 3. Lot matching
    const openLots = new Map<string, Lot[]>();
    const matchedLots: MatchedLot[] = [];
    const ratesUsed: Record<string, number> = {};
    // Carries each matched lot's RAW (unrounded) gainLossEUR alongside the cent-rounded
    // value that lives on the public MatchedLot object (`gainLossEUR` below). Aggregation
    // (step 5) and the Bucket A/B routing/sums must sum these raw values and round only
    // once, at the very end — summing the already-rounded per-lot figures first (as before)
    // accumulates cent-rounding error across many small lots, the same bug category already
    // fixed elsewhere in this file and in src/dichiarazione/engine.ts for carry-forward and
    // Quadro RM. Keyed by object identity (WeakMap) so the public MatchedLot shape itself
    // never gains an extra field.
    const rawGainLossByLot = new WeakMap<MatchedLot, number>();
    const rawGain = (lot: MatchedLot): number =>
      rawGainLossByLot.get(lot) ?? lot.gainLossEUR;

    for (const tx of sorted) {
      // Collect rates used
      if (tx.fxRate !== undefined) {
        ratesUsed[`${tx.currency}:${tx.date}`] = tx.fxRate;
      }
      if (tx.feesFxRate !== undefined && tx.feesCurrency !== undefined) {
        ratesUsed[`${tx.feesCurrency}:${tx.date}`] = tx.feesFxRate;
      }

      if (tx.type === "BUY") {
        // Transaction.quantity is documented (src/types.ts) as "always
        // positive". A non-positive BUY would inject a non-positive-quantity
        // open lot that can corrupt a LATER sell's matching (see
        // INVALID_QUANTITY's doc comment in src/errors.ts) — reject it here,
        // right where the BUY is actually consumed, so the error naturally
        // references this exact transaction. `!(tx.quantity > 0)` (rather
        // than `tx.quantity <= 0`) also rejects NaN, which would otherwise
        // slip through `<= 0` (NaN <= 0 is false) and poison pricePerUnitEUR
        // with the same silent-corruption failure mode this guard exists to
        // prevent.
        if (!(tx.quantity > 0)) {
          throw new CalculationError(
            "INVALID_QUANTITY",
            tx.isin,
            tx.date,
            tx.quantity,
            "BUY",
          );
        }
        const lot: Lot = {
          date: tx.date,
          quantity: tx.quantity,
          pricePerUnitEUR: tx.totalEUR / tx.quantity,
          feesEUR: tx.feesEUR,
          originalQty: tx.quantity,
          fxRate: tx.fxRate,
        };
        if (!openLots.has(tx.isin)) openLots.set(tx.isin, []);
        openLots.get(tx.isin)!.push(lot);
      } else {
        // SELL
        // Transaction.quantity is documented (src/types.ts) as "always
        // positive". A non-positive SELL makes the matching
        // `while (remainingSellQty > 0)` loop below a complete no-op — the
        // SELL would silently vanish with no diagnostic trail, leaving its
        // matching open BUY lot dangling (see INVALID_QUANTITY's doc comment
        // in src/errors.ts). Reject it here, right where the SELL is
        // actually consumed, so the error naturally references this exact
        // transaction. `!(tx.quantity > 0)` (rather than `tx.quantity <= 0`)
        // also rejects NaN, which would otherwise slip through `<= 0` (NaN
        // <= 0 is false) and silently no-op the SELL exactly like the
        // original bug.
        if (!(tx.quantity > 0)) {
          throw new CalculationError(
            "INVALID_QUANTITY",
            tx.isin,
            tx.date,
            tx.quantity,
            "SELL",
          );
        }
        const lots = openLots.get(tx.isin);
        if (!lots || lots.length === 0) {
          throw new CalculationError(tx.isin, tx.date);
        }

        const sellPricePerUnitEUR = tx.totalEUR / tx.quantity;
        let remainingSellQty = tx.quantity;
        // Counts how many lots this SELL's own matching has consumed so far (incremented once
        // per while-loop iteration below, i.e. once per lot touched) — see
        // SELL_CLOSE_TOLERANCE_PER_LOT above for why the exhaustion tolerance scales with it.
        let lotsConsumedThisSell = 0;

        while (remainingSellQty > 0) {
          if (!lots || lots.length === 0) {
            // Open lots are fully exhausted. A residual this small is a broker-rounding
            // artifact (see SELL_CLOSE_TOLERANCE / SELL_CLOSE_TOLERANCE_PER_LOT above), not a
            // real oversell — treat the position as cleanly closed. Anything larger is a genuine
            // mismatch and still throws.
            const dynamicTolerance = Math.min(
              SELL_CLOSE_TOLERANCE_CEILING,
              Math.max(
                SELL_CLOSE_TOLERANCE,
                lotsConsumedThisSell * SELL_CLOSE_TOLERANCE_PER_LOT,
              ),
            );
            if (remainingSellQty <= dynamicTolerance) break;
            throw new CalculationError(tx.isin, tx.date);
          }

          const lot = method === "LIFO" ? lots[lots.length - 1] : lots[0];
          lotsConsumedThisSell++;
          // Both operands are already snapped to QUANTITY_DECIMALS (BUY lots start clean from
          // tx.quantity; carried-over lot/remaining quantities are re-snapped below), so
          // matchedQty — which flows verbatim into the public MatchedLot.quantity field — is
          // guaranteed clean too. roundQty() here is a defensive no-op in the common case, and
          // a real fix in the rare case a caller feeds in an already-noisy tx.quantity.
          const matchedQty = roundQty(Math.min(lot.quantity, remainingSellQty));

          // Fee allocation
          const allocatedBuyFeesEUR =
            lot.feesEUR * (matchedQty / lot.originalQty);
          const allocatedSellFeesEUR = tx.feesEUR * (matchedQty / tx.quantity);

          const buyCostEUR =
            lot.pricePerUnitEUR * matchedQty + allocatedBuyFeesEUR;
          const sellProceedsEUR =
            sellPricePerUnitEUR * matchedQty - allocatedSellFeesEUR;
          const gainLossEUR = sellProceedsEUR - buyCostEUR;

          const matchedLot: MatchedLot = {
            isin: tx.isin,
            product: tx.product,
            quantity: matchedQty,
            buyDate: lot.date,
            sellDate: tx.date,
            buyPriceEUR: lot.pricePerUnitEUR,
            sellPriceEUR: sellPricePerUnitEUR,
            buyCostEUR: roundHalfUp(buyCostEUR),
            sellProceedsEUR: roundHalfUp(sellProceedsEUR),
            gainLossEUR: roundHalfUp(gainLossEUR),
            buyFxRate: lot.fxRate,
            sellFxRate: tx.fxRate,
          };
          matchedLots.push(matchedLot);
          rawGainLossByLot.set(matchedLot, gainLossEUR);

          // Snap immediately after subtracting: this both eliminates near-zero residue (as the
          // old QUANTITY_EPSILON-only check did) AND rounds any non-zero residue (e.g.
          // 0.9 - 0.7 -> 0.19999999999999998) to the nearest realistic trading precision, so the
          // *next* iteration's Math.min() reads a clean value instead of propagating noise into
          // another matched lot's quantity.
          lot.quantity = roundQty(lot.quantity - matchedQty);
          remainingSellQty = roundQty(remainingSellQty - matchedQty);

          if (lot.quantity <= 0) {
            if (method === "LIFO") {
              lots.pop();
            } else {
              lots.shift();
            }
          }
        }
      }
    }

    // 4. Tax-year scoping (TC-171): matching above always ran on the full
    // sorted input regardless of taxYear — ratesUsed above reflects that
    // full input too (TC-175, unaffected by this filter). Only now, after
    // matching completes, are MatchedLots scoped down to those whose
    // sellDate falls in taxYear; every report field below (plusvalenze,
    // minusvalenze, bucketA, bucketB, dichiarazione, and report.lots itself)
    // is computed from this scoped set, not the full matchedLots.
    const scopedLots = matchedLots.filter(
      (lot) => parseInt(lot.sellDate.slice(0, 4), 10) === taxYear,
    );

    // 5. Aggregate — summed from each lot's RAW (unrounded) gain/loss, rounded once at the
    // end (see rawGain/rawGainLossByLot above), not from the already-cent-rounded
    // lot.gainLossEUR. Rounding each lot first and summing those rounded values would
    // accumulate cumulative rounding error across many small lots (e.g. hundreds of DCA
    // lots each with a sub-cent gain that individually rounds to 0.00).
    let plusvalenze = 0;
    let minusvalenze = 0;
    for (const lot of scopedLots) {
      const raw = rawGain(lot);
      if (raw > 0) plusvalenze += raw;
      else minusvalenze += Math.abs(raw);
    }

    // Two-bucket routing (only when classification map provided)
    if (this._options.classification) {
      const classification = this._options.classification;
      const unclassifiedIsins = new Set<string>();

      for (const lot of scopedLots) {
        const entry = classification[lot.isin];
        if (!entry) {
          lot.bucket = "B";
          unclassifiedIsins.add(lot.isin);
        } else if (entry.bucketGain === "A" && rawGain(lot) >= 0) {
          lot.bucket = "A";
        } else {
          lot.bucket = "B";
        }
      }

      for (const isin of unclassifiedIsins) {
        warnings.push(
          `ISIN ${isin} not found in classification map — assigned to Bucket B.`,
        );
      }

      // Bucket A computation (scoped to taxYear — see step 4 above)
      const bucketALots = scopedLots.filter((l) => l.bucket === "A");
      const groupsByRate = new Map<
        number,
        { assetClasses: Set<string>; plusvalenze: number }
      >();
      for (const lot of bucketALots) {
        const entry = classification[lot.isin]!;
        const rate = entry.taxRate;
        // Italian tax law recognizes exactly two rates for Bucket A (redditi
        // di capitale): 26% standard, 12.5% for whitelisted government bonds
        // (Art. 68 co. 5 TUIR). buildQuadroRM (src/dichiarazione/engine.ts)
        // only ever looks for these two exact rates when building the real
        // Modello Redditi PF filing export — any other rate is not a
        // legitimate third bucket, it is invalid/corrupt classification
        // input (e.g. a typo in a hand-edited *.classify.json sidecar).
        // Aggregating it here anyway would let it silently vanish from
        // quadroRM's fixed capitaleAliquota26/capitaleAliquota125 fields
        // later, under-reporting real taxable income with no diagnostic
        // trail — so we fail loudly here instead, before it ever reaches
        // report.bucketA or report.dichiarazione.
        if (rate !== 0.26 && rate !== 0.125) {
          throw new CalculationError("INVALID_TAX_RATE", lot.isin, rate);
        }
        if (!groupsByRate.has(rate))
          groupsByRate.set(rate, { assetClasses: new Set(), plusvalenze: 0 });
        const g = groupsByRate.get(rate)!;
        g.assetClasses.add(entry.assetClass);
        g.plusvalenze += rawGain(lot);
      }
      const bucketAGroups = [...groupsByRate.entries()].map(([taxRate, g]) => ({
        taxRate,
        assetClasses: [...g.assetClasses] as AssetClass[],
        plusvalenze: roundHalfUp(g.plusvalenze),
        imposta: roundHalfUp(g.plusvalenze * taxRate),
      }));
      const bucketAReport: BucketAReport = {
        groups: bucketAGroups,
        totalImposta: roundHalfUp(
          bucketAGroups.reduce((s, g) => s + g.imposta, 0),
        ),
      };

      // Bucket B computation (scoped to taxYear — see step 4 above)
      const bucketBLots = scopedLots.filter((l) => l.bucket === "B");
      let bPlusvalenze = 0;
      let bMinusvalenze = 0;
      for (const lot of bucketBLots) {
        const raw = rawGain(lot);
        if (raw >= 0) bPlusvalenze += raw;
        else bMinusvalenze += Math.abs(raw);
      }
      bPlusvalenze = roundHalfUp(bPlusvalenze);
      bMinusvalenze = roundHalfUp(bMinusvalenze);

      const carryForwards = [...(this._options.carryForward ?? [])].sort(
        (a, b) => a.year - b.year,
      );
      let remaining = bPlusvalenze - bMinusvalenze;
      let carryForwardApplied = 0;
      const carryForwardEntriesRemaining: CarryForwardEntry[] = [];
      for (const entry of carryForwards) {
        // Eligible only if 1 <= taxYear - entry.year <= 4 (Art. 68 co.5
        // TUIR): too-old entries are already skipped below, and an entry
        // dated the same year as, or after, this report's taxYear must be
        // skipped the same way — it has not yet been realized "before" this
        // report, so it cannot offset it.
        if (!isCarryForwardEligible(taxYear, entry.year)) continue;
        const consumed = remaining > 0 ? Math.min(entry.amount, remaining) : 0;
        // Guard mirrors buildQuadroRT's own equivalent update
        // (src/dichiarazione/engine.ts): a non-positive `consumed` — which
        // arises whenever a caller supplies a CarryForward entry with a
        // negative `amount` (nothing in the type or the library/MCP APIs
        // rejects this input) — must never perturb
        // `remaining`/`carryForwardApplied`. Without this guard,
        // `remaining -= consumed` with a negative `consumed` INCREASES
        // `remaining` instead of leaving it untouched, silently inflating
        // bucketB.netResult above the true taxable base and disagreeing with
        // buildQuadroRT's already-guarded quadroRT.imponibileNetto for the
        // same input (the REG-004 invariant).
        if (consumed > 0) {
          carryForwardApplied += consumed;
          remaining -= consumed;
        }
        const residual = roundHalfUp(entry.amount - consumed);
        if (residual > 0) {
          carryForwardEntriesRemaining.push({
            annoOrigine: entry.year,
            importo: residual,
          });
        }
      }
      carryForwardApplied = roundHalfUp(carryForwardApplied);
      // Round once, from the raw (unrounded) `remaining` accumulator — not by
      // rounding carryForwardApplied to cents first and then subtracting that
      // already-rounded total from bPlusvalenze - bMinusvalenze. Those two are
      // NOT equivalent when a supplied carryForward entry has more than 2
      // decimal places: rounding-then-subtracting can land the final 2dp
      // rounding on a different cent than subtracting raw amounts and
      // rounding only the total (e.g. entries 10.005 + 10 = 20.005, which
      // rounds up to 20.01 in isolation but not when part of a larger raw
      // subtraction). This mirrors buildQuadroRT's own "subtract raw amounts,
      // round only the final total" approach (src/dichiarazione/engine.ts)
      // so bucketB.netResult and dichiarazione.quadroRT.imponibileNetto never
      // diverge for the same underlying result.
      const bNetResult = roundHalfUp(remaining);
      const carryForwardRemaining = roundHalfUp(Math.max(0, -bNetResult));
      if (bNetResult < 0) {
        // This year's own new loss, not covered by any supplied
        // carryForward entry — mirrors buildQuadroRT's identical
        // `netResult < 0` branch (src/dichiarazione/engine.ts), appended
        // after the per-entry loop above so ordering stays oldest-first.
        carryForwardEntriesRemaining.push({
          annoOrigine: taxYear,
          importo: carryForwardRemaining,
        });
      }

      const bucketBReport: BucketBReport = {
        plusvalenze: bPlusvalenze,
        minusvalenze: bMinusvalenze,
        carryForwardApplied,
        carryForwardRemaining,
        carryForwardEntriesRemaining,
        netResult: bNetResult,
      };

      // Filter income rows to the tax year and build the dichiarazione report
      // Note: row.date is a plain ISO "YYYY-MM-DD" string. We deliberately avoid
      // constructing a Date object here and reading getFullYear() from it — that
      // parses the string as UTC midnight but reads the year back in the host
      // machine's LOCAL timezone, which silently shifts the year for any negative
      // UTC offset (e.g. "2024-01-01" becomes 2023 in America/New_York). Slicing
      // the year directly out of the ISO string sidesteps timezone conversion
      // entirely, matching the pattern already used by inferTaxYear() above.
      const allIncomeRows = this._options.incomeRows ?? [];
      const filteredIncomeRows = allIncomeRows.filter(
        (row) => parseInt(row.date.slice(0, 4), 10) === taxYear,
      );
      if (filteredIncomeRows.length < allIncomeRows.length) {
        warnings.push(`Income rows outside tax year ${taxYear} were skipped.`);
      }

      const quadroRT = buildQuadroRT(
        bucketBReport,
        this._options.carryForward ?? [],
        taxYear,
      );
      const quadroRM = buildQuadroRM(
        bucketAGroups.length > 0 ? bucketAReport : undefined,
        filteredIncomeRows,
        taxYear,
      );
      const dichiarazioneReport = buildDichiarazioneReport(
        quadroRT,
        quadroRM,
        taxYear,
      );

      return {
        method,
        taxYear,
        plusvalenze: roundHalfUp(plusvalenze),
        minusvalenze: roundHalfUp(minusvalenze),
        netResult: roundHalfUp(plusvalenze - minusvalenze),
        lots: scopedLots,
        ratesUsed,
        warnings,
        generatedAt: new Date().toISOString(),
        bucketA: bucketAGroups.length > 0 ? bucketAReport : undefined,
        bucketB: bucketBReport,
        dichiarazione: dichiarazioneReport,
      };
    } else {
      // Mixed-asset heuristic (no classification map)
      const allIsins = [...new Set(this._transactions.map((t) => t.isin))];
      const hasIePrefix = allIsins.some((isin) => isin.startsWith("IE"));
      const hasOther = allIsins.some((isin) => !isin.startsWith("IE"));
      if (hasIePrefix && hasOther) {
        warnings.push(
          "WARNING: CSV contains mixed instrument types (e.g. ETFs + Stocks).\n" +
            "   Single-bucket calculation may not be fiscally correct.\n" +
            "   Run: minus-tracker classify trades.csv",
        );
      }
    }

    return {
      method,
      taxYear,
      plusvalenze: roundHalfUp(plusvalenze),
      minusvalenze: roundHalfUp(minusvalenze),
      netResult: roundHalfUp(plusvalenze - minusvalenze),
      lots: scopedLots,
      ratesUsed,
      warnings,
      generatedAt: new Date().toISOString(),
    };
  }
}
