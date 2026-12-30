/** Run locally with npx --no-install vite-node scripts/benchmark_payments.ts */
import assert from "node:assert/strict";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { paymentBenchmarkFixture } from "../src/modules/payments/benchmark";
import { calculatePayments, validateOperations, validatePlan } from "../src/modules/payments/engine";
import { headerMapping, previewStatement } from "../src/modules/payments/importPayments";
import { matches, initialFilter, subset, type Filter } from "../src/modules/payments/selection";
import { aging, series } from "../src/modules/payments/series";
import type { Snapshot } from "../src/modules/payments/types";

const { records, operations, query } = paymentBenchmarkFixture();
assert.equal(records.length, 1000);
assert.equal(operations.length, 20000);
assert.equal(records.flatMap((r) => r.payload.payments!.versions[0].stages).length, 5000);
assert.deepEqual(validateOperations(operations, records), []);
for (const r of records) assert.deepEqual(validatePlan(r.payload.payments!), []);

function run<T>(fn: () => T) {
  const start = performance.now();
  const result = fn();
  return { result, ms: performance.now() - start };
}
function stats(times: number[]) {
  const ordered = [...times].sort((a, b) => a - b);
  const approx = (x: number) => Number(x.toFixed(3));
  return {
    firstMs: approx(times[0]),
    medianMs: approx(ordered[Math.floor(times.length / 2)]),
    minMs: approx(ordered[0]),
    maxMs: approx(ordered[ordered.length - 1]),
    runs: times.length,
  };
}
function changeFilter(snapshot: Snapshot, recipient: string) {
  const filter: Filter = { ...initialFilter, performer: recipient, quick: ["Просрочено"] };
  const contracts = snapshot.contracts.filter((c) => !c.excluded && matches(c, filter, snapshot.date));
  const selected = subset(snapshot, contracts);
  return { totals: selected.totals, aging: aging(selected), series: series(selected) };
}

const scans: number[] = [],
  filters: number[] = [],
  charts: number[] = [];
for (let i = 0; i < 11; i++) {
  const scan = run(() => calculatePayments(records, operations, query));
  scans.push(scan.ms);
  const snapshot = scan.result;
  assert.equal(snapshot.totals[0].base, 100_000_000_000);
  assert.equal(snapshot.totals[0].paid, 70_000_000_000);
  assert.equal(snapshot.totals[0].overdue, 12_000_000_000);
  const chart = run(() => [series(snapshot), aging(snapshot)]);
  charts.push(chart.ms);
  const filter = run(() => changeFilter(snapshot, "firm-" + (i % 4)));
  filters.push(filter.ms);
  assert.equal(filter.result.totals[0].count, 250);
  assert.equal(filter.result.totals[0].turnover, 17_500_000_000);
  assert.equal(
    filter.result.aging.reduce((s, b) => s + b.amount, 0),
    3_000_000_000,
  );
}
// Time the import preview separately. Summary timing alone misses per-row journal scans.
const snapshot = calculatePayments(records, operations, query);
function compareBalances(date: string, paid: string) {
  const rows = [
    ["ID договора", "Дата среза", "Оплачено на дату"],
    ...records.map(r => [r.id, date, paid]),
  ];
  const options = {
    rows, header: 0, ...headerMapping(rows[0]), source: "Банк", account: "", inns: {},
    snapshot, ledger: { operations, audit: [], revision: 1 },
  };
  return stats(Array.from({ length: 11 }, () => {
    const { ms, result } = run(() => previewStatement(options));
    assert.equal(result.length, records.length);
    assert.ok(result.every(row => row.status === "Сопоставлено" && row.difference === 0));
    return ms;
  }));
}
console.log(
  JSON.stringify(
    {
      os:
        process.platform === "darwin"
          ? "macOS " + execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim()
          : os.type() + " " + os.release(),
      node: process.version,
      processor: os.cpus()[0].model,
      contracts: records.length,
      stages: 5000,
      operations: operations.length,
      query,
      calculatePayments: stats(scans),
      planAndAging: stats(charts),
      fullSummary: stats(scans.map((ms, i) => ms + charts[i])),
      selectEntityAndOverdueThenRebuildChartsAndTotals: stats(filters),
      importAtReportDate: compareBalances(query.date, "700000"),
      importAtPreviousDate: compareBalances("2026-12-10", "350000"),
      note: "Данные загружены в память. Время подготовки набора, чтения с диска и отрисовки окна не включено.",
    },
    null,
    2,
  ),
);
