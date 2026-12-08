# Financial Correctness Audit & Remediation

> Authoritative review of monetary arithmetic, aggregation, period boundaries, rounding, and cross-platform calculation parity across Web (`web/`), Android (`app/`), and Firestore rules (`firestore.rules`).

## 1. Monetary Representation & Arithmetic

### Verified Invariants
- **Minor-unit foundation:** Both clients represent currency precision at 2 decimal places (`100` minor units per major unit) for all supported currencies (`EUR`, `USD`, `GBP`, `CHF`), bounded strictly to `(0, 1_000_000_000)` in UI validation and `firestore.rules`.
- **Shared parity fixtures:** Both Web (`web/src/utils/moneyParity.test.ts`, `web/src/utils/financialParity.test.ts`) and Android (`MoneyParityTest.kt`, `FinancialParityTest.kt`) assert identical behavior against shared `testdata/money-parity.json` and `testdata/financial-parity.json`.

### Verified Defects Found & Fixed

| ID | Severity | Platform & Location | Defect | Remediation | Status |
|---|---|---|---|---|---|
| FIN-01 | **P0** | Web `web/src/repositories/expenseRepository.ts` (`sumMonthExpenses`) | Accumulated monthly expense totals using raw IEEE 754 `double` addition (`sum += e.amount`) instead of minor units. | Converted accumulation to exact integer minor units (`toMinorUnits` / `fromMinorUnits`). Removed unused `roundAmount` drift helper. | **Fixed & Tested** |
| FIN-02 | **P0** | Android `app/src/main/java/com/aus/ausgegeben/data/AppRepository.kt` (`sumMonthExpenses`) | Offline fallback summation and edit delta subtraction used raw floating-point arithmetic (`sumOf { it.amount }`). | Converted fallback totals and delta adjustments to `CurrencyUtils.toMinorUnits` / `fromMinorUnits`. | **Fixed & Tested** |
| FIN-03 | **P0** | Android `app/src/main/java/com/aus/ausgegeben/ui/AddExpenseViewModel.kt` | Save validation checked `amt <= 0` without enforcing the `< 1e9` upper bound enforced by `firestore.rules`, allowing oversized inputs to fail late with a generic write error. | Added `amt >= 1e9` guard prior to repository submission. | **Fixed & Tested** |
| FIN-04 | **P0** | Android `app/src/main/java/com/aus/ausgegeben/ui/AddExpenseViewModel.kt` & `util/CurrencyUtils.kt` | Default `formatAmount(..., showSymbol = false)` omitted currency symbols across 46 UI call sites, creating ambiguity across `EUR`, `USD`, `GBP`, and `CHF`. | Changed default `showSymbol = true` while keeping explicit `showSymbol = false` for parity/input call sites. | **Fixed & Tested** |
| FIN-05 | **P1** | Web `web/src/utils/periodUtils.ts` (`analyticsDateRangeMillis`) | Omitted `'last_month'` branch and accepted out-of-range month integers (e.g. `'month:2026-15'`) silently rolling into the next year via `new Date(y, m - 1, 1)`. | Added explicit `'last_month'` support and strict integer validation `1 <= m <= 12` with safe fallback to current month. | **Fixed & Tested** |
| FIN-06 | **P1** | Web `web/src/services/categoryBudgets.ts` | Checked `b.monthlyLimit > 0` in raw floating point rather than integer minor units (`toMinorUnits(b.monthlyLimit) > 0`). | Updated guard to `toMinorUnits(b.monthlyLimit) > 0`. | **Fixed & Tested** |
| FIN-07 | **P1** | Web `web/src/views/RecordView.tsx` | Dashboard top-category footnote used `thisMonthExpenses` even when the user selected a different reporting period (e.g., a past month or All Time), showing mismatched insights. | Computed `topExpenseCategoryShare` from `vm.summaryExpenses` (the active reporting period) and made it an interactive filter chip. | **Fixed & Tested** |
| FIN-08 | **P1** | Web `web/src/viewmodels/useAddTransactionViewModel.ts` | Post-save budget alert projected against all current-month expenses including future-dated scheduled entries instead of F-05 spent-to-date semantics. | Scoped budget threshold comparison to actual spent-to-date entries (`dateMillis < startOfTomorrowMillis`) matching Record & Insights budget bars. | **Fixed & Tested** |
| FIN-09 | **P1** | Android `app/src/main/java/com/aus/ausgegeben/ui/components/BudgetProgressBar` (`InsightsStrip.kt`) & `BillsScreen.kt` | Budget comparisons (`spent > budget`, `pace.actualExpenses > pace.budget`) used raw `Double` comparisons susceptible to boundary float drift. | Converted boundary comparisons to `CurrencyUtils.toMinorUnits(...)`. | **Fixed & Tested** |
| FIN-10 | **P1** | Android `app/src/main/java/com/aus/ausgegeben/ui/components/Charts.kt` (`IncomeExpenseOverviewChart`) | Donut share percentages could round independently to `99%` or `101%`, and zero-value slices could draw a phantom `0.5°` dot. | Computed complementary percentages summing strictly to `100%` and skipped drawing arcs when minor units `<= 0L`. | **Fixed & Tested** |
| FIN-11 | **P1** | Web `web/src/utils/amountExpression.ts` (New) | Users entering split bills or receipts (`12.50 + 4.20`, `30 / 2`) had to use an external calculator. | Added safe two-pass arithmetic evaluator operating in exact integer minor units (`+`, `-`, `*`, `/`, `×`, `÷`) with no `eval`/`Function`. | **Shipped & Tested** |

## 2. Transfers, Refunds, Deleted & Future-Dated Transactions

- **Transfers excluded from income/expense/net:** Both `analytics.ts` (Web) and `InsightsAnalytics.kt` (Android) strictly separate `transactionType === 'transfer'` from `totalIncome`, `totalExpenses`, `net`, daily totals, and cash flow trends, while surfacing transfer counts transparently.
- **Future-dated (upcoming) rows (F-05):** Current-month totals clearly separate spent-to-date (`dateMillis < startOfTomorrowMillis`) from upcoming committed rows (`dateMillis >= startOfTomorrowMillis`), labelling anticipated totals and distinguishing actual overspending (expense ink) from projected overspending (warning ink).
- **No currency auto-conversion:** Changing display currency updates formatting only and explicitly notifies the user that historical amounts are not converted, preventing fabricated FX math.

## 3. Date Boundaries, DST & Leap Years

- Calendar month ranges use local-midnight inclusive start and exclusive next-month start (`[start, end)`), handling 28/29/30/31-day months, leap years, and DST transitions cleanly.
- `formatRelativeTimestamp` (`web/src/utils/periodUtils.ts`) now enforces `millis <= now` before reporting `"just now"`, avoiding misleading labels for clock-skewed future timestamps.
- `CashFlowChart` anchors the vertical baseline at `0` (or below if negative) so visual proportions are never exaggerated by a truncated Y-axis.
