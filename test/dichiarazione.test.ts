import { describe, it, expect } from "vitest";
import { buildQuadroRT, buildQuadroRM } from "../src/dichiarazione/engine.js";
import { Calculator } from "../src/calculator/index.js";
import type {
  BucketAReport,
  BucketBReport,
  CarryForward,
  ClassificationMap,
  IncomeRow,
  Transaction,
} from "../src/types.js";

function makeBucketB(plusvalenze: number, minusvalenze: number): BucketBReport {
  return {
    plusvalenze,
    minusvalenze,
    carryForwardApplied: 0,
    carryForwardRemaining: 0,
    netResult: plusvalenze - minusvalenze,
  };
}

describe("TC-081 (TC-D1): net gain, no carry-forward", () => {
  it("computes differenza=800, imposta=208, no CF applied or carried", () => {
    const result = buildQuadroRT(makeBucketB(1000, 200), [], 2024);
    expect(result.plusvalenze).toBe(1000);
    expect(result.minusvalenze).toBe(200);
    expect(result.differenza).toBe(800);
    expect(result.carryForwardApplied).toEqual([]);
    expect(result.imponibileNetto).toBe(800);
    expect(result.imposta).toBe(208);
    expect(result.carryForwardRiportato).toEqual([]);
  });
});

describe("TC-082 (TC-D2): net loss, generates carry-forward entry", () => {
  it("produces carryForwardRiportato with current year and correct importo", () => {
    const result = buildQuadroRT(makeBucketB(300, 800), [], 2024);
    expect(result.differenza).toBe(-500);
    expect(result.imposta).toBe(0);
    expect(result.imponibileNetto).toBe(0);
    expect(result.carryForwardApplied).toEqual([]);
    expect(result.carryForwardRiportato).toEqual([
      { annoOrigine: 2024, importo: 500 },
    ]);
  });
});

describe("TC-083 (TC-D3): CF partially offsets gain", () => {
  const cf: CarryForward[] = [
    { year: 2022, amount: 600 },
    { year: 2023, amount: 400 },
  ];

  it("applies both CF entries oldest-first and taxes the remainder", () => {
    const result = buildQuadroRT(makeBucketB(1500, 0), cf, 2024);
    expect(result.differenza).toBe(1500);
    expect(result.carryForwardApplied).toEqual([
      { annoOrigine: 2022, importo: 600 },
      { annoOrigine: 2023, importo: 400 },
    ]);
    expect(result.imponibileNetto).toBe(500);
    expect(result.imposta).toBe(130);
    expect(result.carryForwardRiportato).toEqual([]);
  });
});

describe("TC-084 (TC-D4): CF fully offsets gain — only consume what is needed", () => {
  const cf: CarryForward[] = [{ year: 2023, amount: 1200 }];

  it("consumes only 800 of the 1200 available, imposta=0, and carries forward the unconsumed 400", () => {
    const result = buildQuadroRT(makeBucketB(800, 0), cf, 2024);
    expect(result.carryForwardApplied).toEqual([
      { annoOrigine: 2023, importo: 800 },
    ]);
    expect(result.imponibileNetto).toBe(0);
    expect(result.imposta).toBe(0);
    // The 2023 entry supplied 1200 but only 800 was needed this year: the
    // remaining 400 is still un-expired (2024 - 2023 = 1 <= 4) and must
    // survive into carryForwardRiportato, not be dropped.
    expect(result.carryForwardRiportato).toEqual([
      { annoOrigine: 2023, importo: 400 },
    ]);
  });
});

describe("TC-085 (TC-D5): expired CF (gap > 4 years)", () => {
  const cf: CarryForward[] = [{ year: 2019, amount: 500 }];

  it("ignores the expired entry and taxes the full gain", () => {
    const result = buildQuadroRT(makeBucketB(1000, 0), cf, 2024);
    expect(result.carryForwardApplied).toEqual([]);
    expect(result.imponibileNetto).toBe(1000);
    expect(result.imposta).toBe(260);
    // Expired (2024 - 2019 = 5 > 4): must not reappear as "remaining" either.
    expect(result.carryForwardRiportato).toEqual([]);
  });
});

describe("Regression: future-dated / same-year CF entry is not applied", () => {
  it("ignores a future-dated entry (year >= taxYear) and taxes the full gain", () => {
    const cf: CarryForward[] = [{ year: 2026, amount: 500 }];
    const result = buildQuadroRT(makeBucketB(1000, 0), cf, 2023);
    expect(result.carryForwardApplied).toEqual([]);
    expect(result.imponibileNetto).toBe(1000);
    expect(result.imposta).toBe(260);
    // Not yet eligible (2023 - 2026 = -3, outside 1..4): must not reappear
    // as "remaining" either — same treatment as an expired entry.
    expect(result.carryForwardRiportato).toEqual([]);
  });

  it("ignores a same-year entry (year === taxYear) and taxes the full gain", () => {
    const cf: CarryForward[] = [{ year: 2023, amount: 500 }];
    const result = buildQuadroRT(makeBucketB(1000, 0), cf, 2023);
    expect(result.carryForwardApplied).toEqual([]);
    expect(result.imponibileNetto).toBe(1000);
    expect(result.imposta).toBe(260);
    expect(result.carryForwardRiportato).toEqual([]);
  });
});

describe("TC-086 (TC-D15): unsorted CF input — must apply oldest-first", () => {
  // Input deliberately in wrong order: 2023, 2021, 2022
  const cf: CarryForward[] = [
    { year: 2023, amount: 400 },
    { year: 2021, amount: 600 },
    { year: 2022, amount: 700 },
  ];

  it("sorts entries by year and applies oldest first, partially consuming 2023", () => {
    // differenza = 1500, total CF = 1700; consume: 2021:600 + 2022:700 + 2023:200 = 1500
    const result = buildQuadroRT(makeBucketB(1500, 0), cf, 2025);
    expect(result.carryForwardApplied).toEqual([
      { annoOrigine: 2021, importo: 600 },
      { annoOrigine: 2022, importo: 700 },
      { annoOrigine: 2023, importo: 200 },
    ]);
    expect(result.imponibileNetto).toBe(0);
    expect(result.imposta).toBe(0);
    expect(result.carryForwardRiportato).toEqual([
      { annoOrigine: 2023, importo: 200 },
    ]);
  });
});

describe("TC-087 (TC-D16): break-even (differenza=0)", () => {
  it("returns all-zero output with empty CF arrays", () => {
    const result = buildQuadroRT(makeBucketB(500, 500), [], 2024);
    expect(result.differenza).toBe(0);
    expect(result.carryForwardApplied).toEqual([]);
    expect(result.imponibileNetto).toBe(0);
    expect(result.imposta).toBe(0);
    expect(result.carryForwardRiportato).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Category 15 — Quadro RM
// ---------------------------------------------------------------------------

const ETF_ISIN = "IE00B4L5Y983";
const BTP_ISIN = "IT0001086567";
const STOCK_ISIN = "US0378331005";

const CLASSIFICATION: ClassificationMap = {
  [ETF_ISIN]: {
    product: "iShares MSCI World",
    assetClass: "ETF",
    bucketGain: "A",
    bucketLoss: "B",
    taxRate: 0.26,
    whiteListed: null,
    confirmedByUser: true,
    source: "openfigi",
  },
  [BTP_ISIN]: {
    product: "BTP 2.5% 2030",
    assetClass: "GovtBondWL",
    bucketGain: "A",
    bucketLoss: "B",
    taxRate: 0.125,
    whiteListed: true,
    confirmedByUser: true,
    source: "openfigi",
  },
  [STOCK_ISIN]: {
    product: "Apple Inc",
    assetClass: "Stock",
    bucketGain: "B",
    bucketLoss: "B",
    taxRate: 0,
    whiteListed: null,
    confirmedByUser: true,
    source: "openfigi",
  },
};

function makeTransaction(overrides: Partial<Transaction>): Transaction {
  return {
    isin: STOCK_ISIN,
    product: "Apple Inc",
    date: "2024-01-10",
    type: "BUY",
    quantity: 1,
    pricePerUnit: 100,
    currency: "EUR",
    totalLocal: -100,
    totalEUR: 100,
    feesEUR: 0,
    fxRate: undefined,
    ...overrides,
  };
}

describe("TC-088 (TC-D6): ETF gain → capitaleAliquota26 populated at 26%", () => {
  it("maps the 0.26 group to capitaleAliquota26 and defaults capitaleAliquota125", () => {
    const bucketA: BucketAReport = {
      groups: [
        {
          taxRate: 0.26,
          plusvalenze: 500,
          imposta: 130,
          assetClasses: ["ETF"],
        },
      ],
      totalImposta: 130,
    };
    const result = buildQuadroRM(bucketA, [], 2024);
    expect(result.capitaleAliquota26).toEqual({
      plusvalenze: 500,
      imposta: 130,
    });
    expect(result.capitaleAliquota125).toEqual({ plusvalenze: 0, imposta: 0 });
  });
});

describe("TC-089 (TC-D7): BTP/WL gain → capitaleAliquota125 populated at 12.5%", () => {
  it("maps the 0.125 group to capitaleAliquota125 and defaults capitaleAliquota26", () => {
    const bucketA: BucketAReport = {
      groups: [
        {
          taxRate: 0.125,
          plusvalenze: 400,
          imposta: 50,
          assetClasses: ["GovtBondWL"],
        },
      ],
      totalImposta: 50,
    };
    const result = buildQuadroRM(bucketA, [], 2024);
    expect(result.capitaleAliquota26).toEqual({ plusvalenze: 0, imposta: 0 });
    expect(result.capitaleAliquota125).toEqual({
      plusvalenze: 400,
      imposta: 50,
    });
  });
});

describe("TC-090 (TC-D11): no incomeRows option → dividendiEsteri/cedole are []", () => {
  it("produces empty arrays end-to-end through Calculator", () => {
    const buy = makeTransaction({
      isin: ETF_ISIN,
      product: "iShares MSCI World",
      date: "2024-01-10",
      type: "BUY",
      quantity: 10,
      totalLocal: -1000,
      totalEUR: 1000,
    });
    const sell = makeTransaction({
      isin: ETF_ISIN,
      product: "iShares MSCI World",
      date: "2024-06-10",
      type: "SELL",
      quantity: 10,
      totalLocal: 1400,
      totalEUR: 1400,
    });
    const report = new Calculator([buy, sell], [], {
      classification: CLASSIFICATION,
    }).calculateGains("LIFO");

    expect(report.dichiarazione).toBeDefined();
    expect(report.dichiarazione!.quadroRM.dividendiEsteri).toEqual([]);
    expect(report.dichiarazione!.quadroRM.cedole).toEqual([]);
  });
});

describe("TC-091 (TC-D17): stocks-only portfolio → bucketA undefined → RM groups both {0,0}", () => {
  it("defaults both capital groups to zero with no error", () => {
    const buy = makeTransaction({
      isin: STOCK_ISIN,
      date: "2024-01-10",
      type: "BUY",
      quantity: 10,
      totalLocal: -1000,
      totalEUR: 1000,
    });
    const sell = makeTransaction({
      isin: STOCK_ISIN,
      date: "2024-06-10",
      type: "SELL",
      quantity: 10,
      totalLocal: 1400,
      totalEUR: 1400,
    });
    const report = new Calculator([buy, sell], [], {
      classification: CLASSIFICATION,
    }).calculateGains("LIFO");

    expect(report.bucketA).toBeUndefined();
    expect(report.dichiarazione!.quadroRM.capitaleAliquota26).toEqual({
      plusvalenze: 0,
      imposta: 0,
    });
    expect(report.dichiarazione!.quadroRM.capitaleAliquota125).toEqual({
      plusvalenze: 0,
      imposta: 0,
    });
  });
});

describe("TC-092 (TC-D14): ETF loss routed to Bucket B / QuadroRT, not QuadroRM", () => {
  it("keeps the ETF loss out of capitaleAliquota26 and shows it in quadroRT.minusvalenze", () => {
    const buy = makeTransaction({
      isin: ETF_ISIN,
      product: "iShares MSCI World",
      date: "2024-01-10",
      type: "BUY",
      quantity: 10,
      pricePerUnit: 105,
      totalLocal: -1050,
      totalEUR: 1050,
    });
    const sell = makeTransaction({
      isin: ETF_ISIN,
      product: "iShares MSCI World",
      date: "2024-06-10",
      type: "SELL",
      quantity: 10,
      pricePerUnit: 100,
      totalLocal: 1000,
      totalEUR: 1000,
    });
    const report = new Calculator([buy, sell], [], {
      classification: CLASSIFICATION,
    }).calculateGains("LIFO");

    expect(report.lots[0].gainLossEUR).toBe(-50);
    expect(report.lots[0].bucket).toBe("B");
    expect(report.bucketA).toBeUndefined();
    expect(report.dichiarazione!.quadroRM.capitaleAliquota26).toEqual({
      plusvalenze: 0,
      imposta: 0,
    });
    expect(report.dichiarazione!.quadroRT.minusvalenze).toBe(50);
  });
});

// ---------------------------------------------------------------------------
// Regression — un-expired carryForward balance silently dropped from
// quadroRT.carryForwardRiportato (end-to-end via the public Calculator API)
// ---------------------------------------------------------------------------

describe("REG-001: partial CF consumption (differenza>0) keeps the unconsumed balance in the export", () => {
  it("consumes only 800 of a supplied 1200 CF entry and reports the remaining 400 in carryForwardRiportato", () => {
    const buy = makeTransaction({
      isin: STOCK_ISIN,
      date: "2024-01-10",
      type: "BUY",
      quantity: 100,
      pricePerUnit: 10,
      totalLocal: -1000,
      totalEUR: 1000,
    });
    const sell = makeTransaction({
      isin: STOCK_ISIN,
      date: "2024-06-10",
      type: "SELL",
      quantity: 100,
      pricePerUnit: 18,
      totalLocal: 1800,
      totalEUR: 1800,
    });

    const report = new Calculator([buy, sell], [], {
      classification: CLASSIFICATION,
      carryForward: [{ year: 2023, amount: 1200 }],
    }).calculateGains("LIFO");

    // Sanity: this is the Bucket B gain the bug report is built around
    // (800 gain, fully offset by the 1200 CF entry down to a net result of 0).
    expect(report.bucketB!.plusvalenze).toBe(800);
    expect(report.bucketB!.minusvalenze).toBe(0);
    expect(report.bucketB!.netResult).toBe(0);
    // Calculator's own (already-correct) per-entry remaining balance.
    expect(report.bucketB!.carryForwardEntriesRemaining).toEqual([
      { annoOrigine: 2023, importo: 400 },
    ]);

    // The actual tax-filing export must NOT drop that 400 balance.
    expect(report.dichiarazione!.quadroRT.carryForwardRiportato).toEqual([
      { annoOrigine: 2023, importo: 400 },
    ]);
    expect(report.dichiarazione!.quadroRT.carryForwardApplied).toEqual([
      { annoOrigine: 2023, importo: 800 },
    ]);
    expect(report.dichiarazione!.quadroRT.imponibileNetto).toBe(0);
    expect(report.dichiarazione!.quadroRT.imposta).toBe(0);
  });
});

describe("REG-002: net loss (differenza<=0) with a pre-existing unconsumed CF entry", () => {
  it("keeps the prior entry's un-expired balance AND adds this year's new loss to carryForwardRiportato", () => {
    const buy = makeTransaction({
      isin: STOCK_ISIN,
      date: "2024-01-10",
      type: "BUY",
      quantity: 100,
      pricePerUnit: 10,
      totalLocal: -1000,
      totalEUR: 1000,
    });
    const sell = makeTransaction({
      isin: STOCK_ISIN,
      date: "2024-06-10",
      type: "SELL",
      quantity: 100,
      pricePerUnit: 7,
      totalLocal: 700,
      totalEUR: 700,
    });

    const report = new Calculator([buy, sell], [], {
      classification: CLASSIFICATION,
      carryForward: [{ year: 2023, amount: 200 }],
    }).calculateGains("LIFO");

    // Bucket B loss this year: 300; no gain available to consume the
    // supplied CF entry, so it must pass through untouched.
    expect(report.bucketB!.plusvalenze).toBe(0);
    expect(report.bucketB!.minusvalenze).toBe(300);
    // bucketB.carryForwardEntriesRemaining must agree with
    // quadroRT.carryForwardRiportato below: both the untouched prior entry
    // AND this year's own new 300 EUR loss belong in the forward-looking
    // balance.
    expect(report.bucketB!.carryForwardEntriesRemaining).toEqual([
      { annoOrigine: 2023, importo: 200 },
      { annoOrigine: 2024, importo: 300 },
    ]);

    expect(report.dichiarazione!.quadroRT.carryForwardApplied).toEqual([]);
    expect(report.dichiarazione!.quadroRT.carryForwardRiportato).toEqual([
      { annoOrigine: 2023, importo: 200 },
      { annoOrigine: 2024, importo: 300 },
    ]);
    expect(report.bucketB!.carryForwardEntriesRemaining).toEqual(
      report.dichiarazione!.quadroRT.carryForwardRiportato,
    );
    expect(report.dichiarazione!.quadroRT.imponibileNetto).toBe(0);
    expect(report.dichiarazione!.quadroRT.imposta).toBe(0);
  });
});

describe("REG-003: multiple CF entries whose independently-rounded consumption would overstate the total", () => {
  it("quadroRT.carryForwardApplied sums to exactly bucketB.carryForwardApplied, never more", () => {
    const buy = makeTransaction({
      isin: STOCK_ISIN,
      date: "2026-01-05",
      type: "BUY",
      quantity: 10,
      pricePerUnit: 10,
      totalLocal: -100,
      totalEUR: 100,
    });
    const sell = makeTransaction({
      isin: STOCK_ISIN,
      date: "2026-06-05",
      type: "SELL",
      quantity: 10,
      pricePerUnit: 10.1005,
      totalLocal: 101.005,
      totalEUR: 101.005,
    });

    // Three carry-forward entries whose consumed amounts (0.335 each, summing
    // exactly to the 1.00 EUR gain) each round half-up independently to a
    // higher cent (0.34, 0.34, 0.33 = 1.01) — one cent more than was ever
    // actually applied or available to absorb.
    const carryForward: CarryForward[] = [
      { year: 2023, amount: 0.335 },
      { year: 2024, amount: 0.335 },
      { year: 2025, amount: 0.335 },
    ];

    const report = new Calculator([buy, sell], [], {
      classification: CLASSIFICATION,
      carryForward,
    }).calculateGains("LIFO");

    const applied = report.dichiarazione!.quadroRT.carryForwardApplied;
    const appliedSum = applied.reduce((s, e) => s + e.importo, 0);

    // The two fields describing "how much CF was consumed this year" must
    // agree exactly.
    expect(appliedSum).toBe(report.bucketB!.carryForwardApplied);
    // The true Bucket-B gain here (sell 101.005 - buy 100) is exactly 1.005 EUR — itself an
    // exact half-cent tie, which must round AWAY from zero (half-up) to 1.01, not 1.00. This
    // expectation was 1 because roundHalfUp's old `Math.round(Math.abs(x) * 100) / 100`
    // implementation computed the raw 1.005 as the double 1.0049999999999955 (IEEE-754 double
    // arithmetic landing a hair below the true tie) and silently rounded it DOWN to 1.00; fixing
    // that bug makes the correctly-available-to-absorb gain (and so the correctly-applied CF
    // total) 1.01, one cent more than before. The invariant this test exists to guard — that
    // applying three independently-tied 0.335 CF entries never overstates what's actually
    // available (naive independent rounding would give 0.34 + 0.34 + 0.34 = 1.02) — still holds,
    // just relative to the now-correct 1.01 total instead of the previously-miscalculated 1.00.
    expect(report.bucketB!.carryForwardApplied).toBe(1.01);

    // A filing must never show more carry-forward applied than there was
    // Bucket-B gain (differenza) to absorb it.
    expect(appliedSum).toBeLessThanOrEqual(
      report.dichiarazione!.quadroRT.differenza,
    );
  });
});

describe("REG-004: a carryForward entry with more than 2 decimal places must not make bucketB.netResult and quadroRT.imponibileNetto disagree", () => {
  it("agrees on the same post-carryforward Bucket B result for identical inputs", () => {
    const buy = makeTransaction({
      isin: STOCK_ISIN,
      date: "2026-01-10",
      type: "BUY",
      quantity: 100,
      pricePerUnit: 10,
      totalLocal: -1000,
      totalEUR: 1000,
    });
    const sell = makeTransaction({
      isin: STOCK_ISIN,
      date: "2026-06-10",
      type: "SELL",
      quantity: 100,
      pricePerUnit: 20,
      totalLocal: 2000,
      totalEUR: 2000,
    });

    // 10.005 + 10 = 20.005, which IEEE-754 represents as
    // 20.005000000000003 — rounding that intermediate sum up to 20.01 (as
    // Calculator used to do, by rounding carryForwardApplied to cents before
    // subtracting it) lands the final 2dp rounding on a different cent than
    // subtracting the raw 20.005 and rounding only the final total once (as
    // buildQuadroRT already did). Both fields describe the exact same
    // underlying post-carryforward Bucket B result and must never diverge.
    const carryForward: CarryForward[] = [
      { year: 2024, amount: 10.005 },
      { year: 2025, amount: 10 },
    ];

    const report = new Calculator([buy, sell], [], {
      classification: CLASSIFICATION,
      carryForward,
    }).calculateGains("LIFO");

    expect(report.bucketB!.netResult).toBe(
      report.dichiarazione!.quadroRT.imponibileNetto,
    );
    expect(report.bucketB!.netResult).toBe(980);
    expect(report.dichiarazione!.quadroRT.imponibileNetto).toBe(980);
    expect(report.dichiarazione!.quadroRT.imposta).toBe(254.8);
  });
});

describe("REG-005: dividendiEsteri/cedole amounts must be rounded to 2 decimal places", () => {
  it("rounds lordo/rittenutaEstera on dividendiEsteri and importo/rittenutaEstera on cedole", () => {
    // 100/3 and 15/7 are classic non-terminating binary fractions
    // (33.333333333333336 and 2.1428571428571432 respectively) — exactly the
    // kind of unrounded EUR figure IncomeRow.grossAmount/withholdingTax carry
    // internally (e.g. after FX conversion). Before the fix, buildQuadroRM
    // passed these straight through to the report; after the fix, they must
    // come out rounded half-up to 2dp, just like every QuadroRT figure.
    const incomeRows: IncomeRow[] = [
      {
        isin: STOCK_ISIN,
        product: "Apple Inc",
        date: "2024-03-01",
        incomeType: "dividend",
        grossAmount: 100 / 3, // 33.333333333333336
        withholdingTax: 15 / 7, // 2.1428571428571432
        currency: "USD",
        fxRate: 1.08,
      },
      {
        isin: BTP_ISIN,
        product: "BTP 2.5% 2030",
        date: "2024-04-01",
        incomeType: "coupon",
        grossAmount: 50 / 3, // 16.666666666666668
        withholdingTax: 7 / 3, // 2.3333333333333335
        currency: "EUR",
      },
    ];

    // Sanity check the inputs actually are unrounded before we assert the
    // output is rounded — otherwise this test wouldn't be exercising the bug.
    expect(incomeRows[0].grossAmount).not.toBe(33.33);
    expect(incomeRows[0].withholdingTax).not.toBe(2.14);
    expect(incomeRows[1].grossAmount).not.toBe(16.67);
    expect(incomeRows[1].withholdingTax).not.toBe(2.33);

    const result = buildQuadroRM(undefined, incomeRows, 2024);

    expect(result.dividendiEsteri).toHaveLength(1);
    expect(result.dividendiEsteri[0].lordo).toBe(33.33);
    expect(result.dividendiEsteri[0].rittenutaEstera).toBe(2.14);

    expect(result.cedole).toHaveLength(1);
    expect(result.cedole[0].importo).toBe(16.67);
    expect(result.cedole[0].rittenutaEstera).toBe(2.33);
  });

  it("also rounds end-to-end through the public Calculator API", () => {
    const buy = makeTransaction({
      isin: STOCK_ISIN,
      date: "2024-01-10",
      type: "BUY",
      quantity: 10,
      totalLocal: -1000,
      totalEUR: 1000,
    });
    const sell = makeTransaction({
      isin: STOCK_ISIN,
      date: "2024-06-10",
      type: "SELL",
      quantity: 10,
      totalLocal: 1400,
      totalEUR: 1400,
    });

    const incomeRows: IncomeRow[] = [
      {
        isin: STOCK_ISIN,
        product: "Apple Inc",
        date: "2024-03-01",
        incomeType: "dividend",
        grossAmount: 100 / 3,
        withholdingTax: 15 / 7,
        currency: "USD",
        fxRate: 1.08,
      },
    ];

    const report = new Calculator([buy, sell], [], {
      classification: CLASSIFICATION,
      incomeRows,
    }).calculateGains("LIFO");

    expect(report.dichiarazione!.quadroRM.dividendiEsteri[0].lordo).toBe(
      33.33,
    );
    expect(
      report.dichiarazione!.quadroRM.dividendiEsteri[0].rittenutaEstera,
    ).toBe(2.14);
  });
});

describe("REG-006: a negative-amount carryForward entry must not inflate bucketB.netResult", () => {
  it("treats a negative CF entry as a no-op instead of increasing remaining, agreeing with quadroRT.imponibileNetto", () => {
    const buy = makeTransaction({
      isin: STOCK_ISIN,
      date: "2024-01-10",
      type: "BUY",
      quantity: 10,
      pricePerUnit: 100,
      totalLocal: -1000,
      totalEUR: 1000,
    });
    const sell = makeTransaction({
      isin: STOCK_ISIN,
      date: "2024-06-10",
      type: "SELL",
      quantity: 10,
      pricePerUnit: 200,
      totalLocal: 2000,
      totalEUR: 2000,
    });

    // A caller (e.g. an MCP tool argument or a hand-built CarryForward[])
    // supplies a prior-year loss with the wrong sign — a plausible mistake by
    // analogy with gainLossEUR, which IS negative for losses elsewhere in
    // this codebase. Nothing in the CarryForward type or the library API
    // forbids this (only the CLI's own flag parser rejects it).
    //
    // Before the fix: remaining = 1000 (bPlusvalenze - bMinusvalenze), and
    // Math.min(-500, 1000) === -500, so `remaining -= consumed` becomes
    // `remaining -= (-500)`, i.e. remaining INCREASES to 1500 — a negative
    // carryForward entry silently inflates the taxable base above what it
    // would be with no carryForward supplied at all, and
    // carryForwardApplied comes out negative (-500) too.
    const report = new Calculator([buy, sell], [], {
      classification: CLASSIFICATION,
      carryForward: [{ year: 2023, amount: -500 }],
    }).calculateGains("LIFO");

    // Bucket B gain this year is exactly 1000 (2000 sell - 1000 buy); a
    // negative CF entry must never move it, in either direction.
    expect(report.bucketB!.netResult).toBe(1000);
    expect(report.bucketB!.carryForwardApplied).toBe(0);

    // The REG-004 invariant: bucketB.netResult and
    // dichiarazione.quadroRT.imponibileNetto must always agree for the same
    // underlying result — buildQuadroRT already guards this input shape
    // correctly, so this pins Calculator's own loop to the same behavior.
    expect(report.bucketB!.netResult).toBe(
      report.dichiarazione!.quadroRT.imponibileNetto,
    );
    expect(report.dichiarazione!.quadroRT.imponibileNetto).toBe(1000);
  });
});

// ---------------------------------------------------------------------------
// Category 13 — Income-row tax-year filtering (Calculator integration)
// ---------------------------------------------------------------------------

describe("TC-076: income row outside tax year → excluded from dichiarazione with warning", () => {
  it("filters the out-of-year row and emits exactly one warning", () => {
    const buy = makeTransaction({
      isin: STOCK_ISIN,
      date: "2024-01-10",
      type: "BUY",
      quantity: 10,
      totalLocal: -1000,
      totalEUR: 1000,
    });
    const sell = makeTransaction({
      isin: STOCK_ISIN,
      date: "2024-06-10",
      type: "SELL",
      quantity: 10,
      totalLocal: 1400,
      totalEUR: 1400,
    });

    const wrongYear: IncomeRow = {
      isin: STOCK_ISIN,
      product: "Apple Inc",
      date: "2023-06-01",
      incomeType: "dividend",
      grossAmount: 30,
      withholdingTax: 4.5,
      currency: "EUR",
    };
    const correctYear: IncomeRow = {
      isin: STOCK_ISIN,
      product: "Apple Inc",
      date: "2024-07-01",
      incomeType: "dividend",
      grossAmount: 40,
      withholdingTax: 6,
      currency: "EUR",
    };

    const report = new Calculator([buy, sell], [], {
      classification: CLASSIFICATION,
      incomeRows: [wrongYear, correctYear],
    }).calculateGains("LIFO");

    expect(report.dichiarazione!.quadroRM.dividendiEsteri).toHaveLength(1);
    expect(report.dichiarazione!.quadroRM.dividendiEsteri[0].lordo).toBe(40);
    expect(report.warnings).toContain(
      "Income rows outside tax year 2024 were skipped.",
    );
    expect(report.dichiarazione!.annoImposta).toBe(2024);
  });
});

// ---------------------------------------------------------------------------
// Category 16 — Decimal precision
// ---------------------------------------------------------------------------

describe("TC-093 (TC-D13): monetary values exact to 2dp, no float drift", () => {
  it("RT: imponibileNetto=1000.01 → imposta=260.00", () => {
    const result = buildQuadroRT(makeBucketB(1000.01, 0), [], 2024);
    expect(result.imponibileNetto).toBe(1000.01);
    expect(result.imposta).toBe(260.0);
  });

  it("RM: capitaleAliquota125.plusvalenze=400.33 → imposta=50.04 (end-to-end)", () => {
    const buy = makeTransaction({
      isin: BTP_ISIN,
      product: "BTP 2.5% 2030",
      date: "2024-01-10",
      type: "BUY",
      quantity: 1,
      pricePerUnit: 1000,
      totalLocal: -1000,
      totalEUR: 1000,
    });
    const sell = makeTransaction({
      isin: BTP_ISIN,
      product: "BTP 2.5% 2030",
      date: "2024-06-10",
      type: "SELL",
      quantity: 1,
      pricePerUnit: 1400.33,
      totalLocal: 1400.33,
      totalEUR: 1400.33,
    });
    const report = new Calculator([buy, sell], [], {
      classification: CLASSIFICATION,
    }).calculateGains("LIFO");

    expect(report.dichiarazione!.quadroRM.capitaleAliquota125).toEqual({
      plusvalenze: 400.33,
      imposta: 50.04,
    });
  });

  it("RT: differenza=999.99 with CF=333.33 → imponibileNetto=666.66, imposta=173.33", () => {
    const result = buildQuadroRT(
      makeBucketB(999.99, 0),
      [{ year: 2023, amount: 333.33 }],
      2024,
    );
    expect(result.imponibileNetto).toBe(666.66);
    expect(result.imposta).toBe(173.33);
  });
});
