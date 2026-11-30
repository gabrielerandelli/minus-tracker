import { describe, it, expect } from "vitest";
import type { Transaction, ClassificationMap } from "../src/types.js";
import { Calculator } from "../src/calculator/index.js";

/**
 * TC-122b: bucketB.carryForwardEntriesRemaining must include THIS year's own
 * new, uncovered loss — not just the unused residual of supplied entries.
 *
 * Regression for the bug where Calculator.calculateGains() built
 * bucketBReport.carryForwardEntriesRemaining by iterating only over the
 * caller-supplied `options.carryForward` entries. When this tax year itself
 * produces a new, uncovered Bucket B loss (bNetResult < 0, with no — or
 * insufficient — supplied carryForward to offset it), that loss was reflected
 * in the aggregate `carryForwardRemaining` number but never appended as its
 * own entry to `carryForwardEntriesRemaining`, silently dropping it from what
 * a caller is documented to feed back in as next year's `carryForward` input
 * (violating the 4-year carry-forward entitlement under Art. 68 co.5 TUIR).
 *
 * This also must agree with the sibling field
 * `report.dichiarazione.quadroRT.carryForwardRiportato`, which already
 * builds this entry correctly (buildQuadroRT in src/dichiarazione/engine.ts).
 *
 * Scenario: Bucket B, taxYear 2024, a loss of 5000 bought -> 3000 sold (minus
 * fees), with NO supplied carryForward entries at all. The entire uncovered
 * loss must appear in carryForwardEntriesRemaining as { annoOrigine: 2024,
 * importo: <loss> }.
 */

const ETF_ISIN = "IE00B4L5Y983";

const CLASSIFICATION: ClassificationMap = {
  [ETF_ISIN]: {
    product: "iShares Core MSCI World",
    assetClass: "ETF",
    bucketGain: "A",
    bucketLoss: "B",
    taxRate: 0.26,
    whiteListed: null,
    confirmedByUser: true,
    source: "user",
  },
};

const transactions: Transaction[] = [
  {
    isin: ETF_ISIN,
    product: "iShares Core MSCI World",
    date: "2024-01-10",
    type: "BUY",
    quantity: 100,
    pricePerUnit: 50,
    currency: "EUR",
    totalLocal: 5000,
    totalEUR: 5000,
    feesEUR: 1,
  },
  {
    isin: ETF_ISIN,
    product: "iShares Core MSCI World",
    date: "2024-06-20",
    type: "SELL",
    quantity: 100,
    pricePerUnit: 30,
    currency: "EUR",
    totalLocal: 3000,
    totalEUR: 3000,
    feesEUR: 1,
  },
];

describe("TC-122b: carryForwardEntriesRemaining includes this year's own new uncovered loss", () => {
  const report = new Calculator(transactions, [], {
    classification: CLASSIFICATION,
    carryForward: [],
  }).calculateGains("LIFO");

  it("infers taxYear 2024", () => {
    expect(report.taxYear).toBe(2024);
  });

  it("produces a net Bucket B loss with nothing to offset it", () => {
    expect(report.bucketB?.netResult).toBeLessThan(0);
    expect(report.bucketB?.carryForwardRemaining).toBeGreaterThan(0);
  });

  it("includes this year's own uncovered loss as a carryForwardEntriesRemaining entry", () => {
    const magnitude = Math.abs(report.bucketB!.netResult);
    expect(report.bucketB?.carryForwardEntriesRemaining).toEqual([
      { annoOrigine: 2024, importo: magnitude },
    ]);
  });

  it("agrees with dichiarazione.quadroRT.carryForwardRiportato for the same report", () => {
    expect(report.bucketB?.carryForwardEntriesRemaining).toEqual(
      report.dichiarazione?.quadroRT.carryForwardRiportato,
    );
  });
});
