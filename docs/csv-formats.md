[← Back to README](../README.md) · [All docs](README.md)

# CSV Formats

## DEGIRO CSV Format

Export from **Activity → Transactions** (NOT the Account Statement) in your DEGIRO account. Use the default export with all columns selected.

Supported currencies: **EUR** (no conversion), **USD**, **GBP**, **CHF** (bundled ECB historical rates, 2019–present).

Dates in the DEGIRO export are in `DD-MM-YYYY` format; the parser converts them to ISO automatically. A `Date` cell that is blank, not shaped like `DD-MM-YYYY`, or shaped right but not a real calendar date (e.g. `31-02-2024`) is skipped with an `INVALID_DATE` warning (or `INVALID_DATE_INCOME` on a dividend/coupon/tax income row), same as a missing ISIN below — the row is dropped rather than kept with a corrupted date.

Rows with a missing ISIN, unsupported currency, an invalid date, or no ECB rate within 3 trading days of the trade date are skipped with a warning (not an error) — run `validate` to inspect them before calculating.

Numeric columns (`Quantity`, `Price`, `Local value`, `Transaction costs`) may use a thousands-separator comma (e.g. `2,500`), which some spreadsheet software adds when re-saving a CSV — the parser normalizes these correctly rather than misreading them.

`Transaction costs currency` is read independently from `Local value currency` — a fee billed in a different currency than the trade itself (e.g. an FX/connectivity surcharge on an otherwise EUR-denominated trade) is converted to EUR using the ECB rate for its own currency and date, not assumed to already be in EUR. The same missing-ISIN/unsupported-currency/no-ECB-rate skip-with-warning rule above applies to the fee currency too — except when the cell is simply **blank** while `Transaction costs` is non-zero: the row is kept, the fee is assumed to be in the trade's own `Local value currency`, and a `FEE_CURRENCY_ASSUMED` warning is added so you can double-check the assumption against your broker statement.

## Interactive Brokers CSV Format (beta)

> ⚠️ **Beta support.** The IBKR column spec was derived from Interactive Brokers' public
> documentation and third-party open-source importers, **not yet validated against a real user
> export**. Always double-check the output before relying on it for a tax filing, and
> [open an issue](https://github.com/gabrielerandelli/minus-tracker/issues) if you spot a
> mismatch against your own export.

Unlike DEGIRO, IBKR has no fixed export — the first time, you need to configure an **Activity
Flex Query** in **IBKR Client Portal**:

1. In Client Portal, go to **Performance & Reports** → **Flex Queries** (or **Reports** →
   **Flex Queries**, depending on your interface version)
2. Create a new **Activity Flex Query**
3. Enable the **Trades** section (required) and, if you also want capital-income handling,
   **Dividends**, **Withholding Tax**, and **Interest** (optional)
4. In the query's format settings, set:
   - **Date format:** `yyyyMMdd`
   - **Field delimiter:** comma
   - **Include header row:** yes
5. Save and run the query, then download the result as **CSV** (up to 5 years of history in a
   single export)

The downloaded file has all enabled sections concatenated into one CSV — that's expected,
`IBKRParser` parses each section independently. Supported currencies: same as DEGIRO (EUR, USD,
GBP, CHF). The broker (DEGIRO/IBKR) is auto-detected from the file's contents; use
`--broker ibkr` to force it explicitly.

Trades rows with a missing ISIN, zero quantity, unsupported currency, an invalid `TradeDate`,
no ECB rate within 3 trading days of the trade date, or a `Buy/Sell` value other than exactly
`BUY` or `SELL` are skipped with a warning (not an error), same as DEGIRO — run `validate` to
inspect them before calculating. As with DEGIRO's `Transaction costs currency`, a **blank**
`IBCommissionCurrency` cell on a row with a non-zero `IBCommission` does not skip the row: the
commission is assumed to be in the trade's own `CurrencyPrimary`, flagged with a
`FEE_CURRENCY_ASSUMED` warning.

A `TradeDate` (in `Trades`) or `Date` (in `Dividends`/`Withholding Tax`/`Interest`) cell that is
blank, not exactly 8 digits, or 8 digits but not a real calendar date (e.g. `20241301`,
`20240230`) is skipped with an `INVALID_DATE` warning naming the section and row — the row is
dropped rather than kept with a corrupted date, same treatment as a missing ISIN.

Numeric columns (`Quantity`, `TradePrice`, `IBCommission`, and `Amount` in the `Dividends`/
`Withholding Tax`/`Interest` sections) may use a thousands-separator comma (e.g. `2,500`), which
some spreadsheet software adds when re-saving a CSV — the parser normalizes these correctly
rather than misreading them.

For instruments like options and futures, trade value is computed applying the optional
`Multiplier` column (e.g. 100 for a standard equity option), which defaults to 1 when the column
is absent.

If the same `ISIN` appears on `Trades` rows with more than one distinct `AssetCategory` (e.g. a
stock's own rows and an option/future row sharing the underlying's ISIN — some real exports leave
an option's own ISIN blank and a pipeline backfills it with the underlying's), only the dominant
`AssetCategory` for that ISIN — the one with the most rows, ties broken by whichever was
encountered first in the file — is kept; the rest are excluded with a warning naming both
categories and their row counts. `Calculator` matches lots purely by ISIN, so without this guard
a 1-contract option lot could silently cross-match against the stock's per-share lots as if 1
contract equalled 1 share, fabricating a gain or loss. Run `validate` to see which `AssetCategory`
was kept/dropped for an affected ISIN.
For `BOND` rows, `TradePrice` is treated as a **percentage of face/par value** (e.g. a
`TradePrice` of `98` means "98% of par"), not an absolute per-unit cash price — the standard
bond-market quoting convention, also reflected in IBKR's own documentation. `Quantity` is read as
the face/par value of the position, not a share count. Without this scaling, a bond trade's
cost/proceeds basis would be overstated by roughly 100x (e.g. a true 400 EUR gain miscalculated
as 40,000 EUR). Other asset categories (`STK`, `OPT`, `FUT`, …) are unaffected.
A `Trades` row with a **negative** `TradePrice` is skipped with a warning rather than calculated.
This is real market history for some derivatives (e.g. CME WTI crude oil futures settled at
-$37.63/barrel on 2020-04-20) rather than malformed data, but this release has no supported way to
correctly compute Italian capital gains/losses for a negative-price settlement — attempting to
anyway previously produced a silently wrong result (a real loss reported as a gain). If you hit
this warning, handle that trade manually rather than relying on the generated report for it.

A `Dividends` row with a non-positive `Amount` — which IBKR uses to reverse or reclassify (e.g.
as return-of-capital) a previously-paid dividend — is excluded entirely: it produces no income
row and no warning, and the original payment it corrects is still reported in full. This is a
known simplification: without a column linking a reversal to the specific payment it corrects,
netting it against same-ISIN/currency dividends would risk rescaling *other*, unrelated payments
for the same instrument (e.g. a quarterly dividend payer where only one quarter is ever
reversed). A negative-amount `Bond` `Interest` row is excluded the same way.

A `Withholding Tax` row's `Amount` is normally negative (a debit); IBKR reports a later
correction/reversal of that same withholding as a positive `Amount` sharing the exact same
(ISIN, Date, `CurrencyPrimary`) key as the debit it corrects. Unlike the `Dividends` case above,
these same-key rows are netted together (not excluded): the key already includes `Date`, so a
same-key reversal can only be about that one specific withholding event, not some unrelated
payment. A full reversal nets the reported withholding to 0, a partial correction nets it to the
true remaining amount, and an over-correction (or a standalone non-negative row with nothing to
net against) is floored at 0 rather than reported as withheld tax.
`Withholding Tax` rows, by contrast, **are** netted — but only within the same `(ISIN, Date,
CurrencyPrimary)` key the parser already groups them by before matching them to an income row. A
genuine withholding charge is reported with a negative `Amount`; a same-day correction or
reversal of that exact charge is reported with the opposite (positive) sign and shares that same
key, so it nets safely against the precise charge it corrects without ever affecting another
row — a full reversal nets `withholdingTax` to `0`, a partial one nets it down proportionally,
and the foreign tax credit never comes out doubled or inflated by a broker-side correction.

## Next steps

- [CLI Usage](cli-usage.md) — validate and calculate against your CSV
- [FAQ / Troubleshooting](faq.md) — common CSV-related errors

[← Back to README](../README.md) · [All docs](README.md)
