// SBK_PAYMENT_REPORTS=/tmp/test [SBK_PAYMENT_BENCH=1] npx --no-install vite-node scripts/payment_excel_examples.ts
// SBK_PAYMENT_REPORTS=/tmp/test cargo test --manifest-path src-tauri/Cargo.toml --lib payment_excel::tests::write_examples -- --ignored --nocapture
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { platform, arch, release } from "node:os";
import { calculatePayments } from "../src/modules/payments/engine";
import { buildPaymentWorkbook, type PaymentExportMode } from "../src/modules/payments/excel";
import { controlExample } from "../src/modules/payments/fixture";
import { paymentBenchmarkFixture } from "../src/modules/payments/benchmark";
import type { Snapshot } from "../src/modules/payments/types";

const dir = process.env.SBK_PAYMENT_REPORTS;
if (!dir) throw Error("Укажите отдельную папку в SBK_PAYMENT_REPORTS.");
mkdirSync(dir, { recursive: true });

function write(name: string, snapshot: Snapshot, mode: PaymentExportMode, hidden = false) {
  const started = performance.now();
  const report = buildPaymentWorkbook({
    snapshot,
    mode,
    hidden,
    allContracts: true,
    filters: "Учебная выборка   ·   Все заказчики",
  });
  const data = JSON.stringify(report);
  console.log(name, "построение данных книги с сериализацией", (performance.now() - started).toFixed(2), "мс");
  writeFileSync(join(dir!, name + ".json"), data, { flag: "wx" });
}
const example = controlExample();
const snapshot = calculatePayments(example.records, example.operations, example.query);
write("Контроль_оплат_2026-12-25_Сводка", snapshot, "manager");
write("Контроль_оплат_2026-12-25_Реестр", snapshot, "full");

if (process.env.SBK_PAYMENT_BENCH === "1") {
  const { records, operations, query } = paymentBenchmarkFixture();
  const started = performance.now();
  const full = calculatePayments(records, operations, query);
  console.log(
    platform(),
    arch(),
    release(),
    "1000 договоров, 5000 этапов, 20000 платежей. Расчёт среза",
    (performance.now() - started).toFixed(2),
    "мс",
  );
  if (full.totals[0].paid !== 70_000_000_000 || full.totals[0].remaining !== 30_000_000_000)
    throw Error("Проверьте итог на 1000 договорах.");
  write("benchmark-1000", full, "full");
}
if (process.env.SBK_PAYMENT_VARIANTS === "1") {
  write("hidden", snapshot, "full", true);
  write("contract", snapshot, "contract");
  const filtered = calculatePayments(example.records, example.operations, {
    date: "2026-12-15",
    from: "2026-12-05",
    to: "2026-12-15",
  });
  write("manager-before", filtered, "manager");
  write("full-before", filtered, "full");
}
