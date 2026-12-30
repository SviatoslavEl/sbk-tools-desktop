// Isolated end-to-end fixture. SBK_PAYMENT_CASE must be a new directory.
// 1. vite-node scripts/payment_acceptance.ts
// 2. cargo test --manifest-path src-tauri/Cargo.toml --lib replay_payment_case -- --ignored
// 3. vite-node scripts/payment_acceptance.ts
// 4. SBK_PAYMENT_REPORTS="$SBK_PAYMENT_CASE/reports" cargo test --manifest-path src-tauri/Cargo.toml --lib payment_excel::tests::write_examples -- --ignored
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeCompanyDirectory, emptyCompany } from "../src/modules/contracts/companies";
import { calculatePayments, validateOperations, validatePlan } from "../src/modules/payments/engine";
import { buildPaymentWorkbook } from "../src/modules/payments/excel";
import { controlExample } from "../src/modules/payments/fixture";
import {
  arrangeChange,
  limitAllocations,
  parties,
  refundable,
  suggestAllocations,
} from "../src/modules/payments/PaymentDialog";
import { prepareChange } from "../src/modules/payments/store";
import { reconcilePlan } from "../src/modules/payments/terms";
import type { Change, ContractRecord, Ledger, Operation } from "../src/modules/payments/types";

const dir = process.env.SBK_PAYMENT_CASE;
if (!dir) throw Error("Set SBK_PAYMENT_CASE to a new directory");
const reopened = join(dir, "reopened.json");
const query = { date: "2026-12-26", from: "2026-12-01", to: "2026-12-31" };
const checks = [
  ["01-plan", 0, 40_000, 60_000, 0],
  ["02-partial", 15_000, 25_000, 60_000, 1],
  ["03-full", 100_000, 0, 0, 2],
  ["04-corrected", 95_000, 0, 5_000, 4],
  ["05-reversed", 15_000, 25_000, 60_000, 5],
] as const;
// The journal update and explicit approval are separate transactions.
const revisionFor = (index: number) => index * 2 + 1;
type Saved = { record: ContractRecord; ledger: Ledger };

function verify(state: Saved, index: number) {
  const [name, paid, left1, left2, expectedCount] = checks[index];
  const { record, ledger } = state;
  assert.equal(ledger.revision, revisionFor(index));
  assert.equal(ledger.operations.length, expectedCount);
  assert.equal(record.payload.paidAmount, paid);
  assert.equal(record.payload.customerCompanyId, "demo-customer");
  assert.deepEqual(validateOperations(ledger.operations, [record]), []);
  const snapshot = calculatePayments([record], ledger.operations, query);
  const c = snapshot.contracts[0];
  const total = snapshot.totals[0];
  assert.equal(c.paid, paid * 100);
  assert.equal(c.remaining, (100_000 - paid) * 100);
  assert.deepEqual(
    c.stages.map((s) => s.remaining),
    [left1 * 100, left2 * 100],
  );
  assert.deepEqual(
    c.lines.map((l) => l.remaining),
    [left1 * 100, left2 * 100],
  );
  assert.equal(c.progressPct, 70);
  assert.equal(c.acceptedPct, 40);
  assert.equal(c.paidPct, paid / 1000);
  assert.equal(total.turnover, paid * 100);
  assert.equal(total.overdue, left1 * 100);
  assert.equal(total.upcoming, left2 * 100);
  const report = buildPaymentWorkbook({
    snapshot,
    mode: "full",
    hidden: false,
    allContracts: true,
    filters: "Учебный контрагент",
  });
  assert.equal(report.remaining, (100_000 - paid) * 100);
  assert.equal(report.progress, 0.7);
  assert.equal(report.accepted, 0.4);
  assert.equal(report.paid, paid / 100_000);
  const rows = (label: string) => report.sections.find((s) => s.name === label)!.rows;
  assert.equal(rows("Договоры")[0][13], (100_000 - paid) * 100);
  assert.deepEqual(
    rows("Этапы").map((r) => r[15]),
    [left1 * 100, left2 * 100],
  );
  assert.equal(rows("Платежи").length, expectedCount);
  assert.equal(rows("Этапы")[0][11], (40_000 - left1) / 40_000);
  console.log(
    name,
    "paid",
    paid,
    "remaining",
    left1 + left2,
    "stages",
    left1,
    left2,
    "work",
    c.progressPct,
    "accepted",
    c.acceptedPct,
    "paid %",
    c.paidPct,
  );
  return report;
}

function verifyPending({ record, ledger }: Saved, index: number) {
  const [, paid, , , count] = checks[index];
  assert.equal(ledger.revision, revisionFor(index) - 1);
  assert.equal(ledger.operations.length, count);
  const snapshot = calculatePayments([record], ledger.operations, query);
  const c = snapshot.contracts[0];
  assert.equal(c.paid, paid * 100);
  assert.equal(c.paidPct, null);
  assert.equal(c.receiptsChecked, false);
  assert.match(buildPaymentWorkbook({ snapshot, mode: "full", hidden: false }).coverage, /Сверено 0 из 1/);
}

function prepare() {
  const record = controlExample().records[0];
  const data = record.payload;
  const plan = data.payments!;
  delete data.payments;
  Object.assign(data, {
    amount: 100_000,
    paidAmount: 0,
    paymentStatus: "Ожидается",
    paymentActualDate: "",
    responsible: "Тестовый менеджер",
  });
  const version = plan.versions[0];
  version.amount = 10_000_000;
  version.lines = version.stages.map((s, i) => {
    const amount = [4_000_000, 6_000_000][i];
    s.amount = amount;
    const due = ["2026-12-15", "2027-01-16"][i];
    return {
      id: "final-" + (i + 1),
      kind: "Расчёт",
      amount,
      parts: [{ stageId: s.id, amount }],
      original: due,
      due,
      changes: [],
    };
  });
  plan.documents[0].amount = plan.documents[0].parts[0].amount = 4_000_000;
  assert.deepEqual(validatePlan(plan), []);
  const companies = normalizeCompanyDirectory({
    schemaVersion: 3,
    companies: [
      { ...emptyCompany(record.createdAt, data.customerCompanyId), name: data.customer, scope: "external" },
      {
        ...emptyCompany(record.createdAt, data.performingLegalEntityId),
        name: data.performingLegalEntity,
        scope: "internal",
      },
    ],
  });
  let state: Saved = {
    record: structuredClone(record),
    ledger: { revision: 0, operations: [], audit: [], timeZone: "Europe/Moscow" },
  };
  const seed = {
    records: [record],
    ledger: state.ledger,
    companies,
    requests: [] as ReturnType<typeof prepareChange>[],
  };
  function commit(change: Change) {
    const req = prepareChange("isolated", [state.record], state.ledger, change, query.date);
    seed.requests.push(req);
    state = {
      record: { ...state.record, payload: { ...state.record.payload, ...req.records[0].fields } },
      ledger: {
        ...state.ledger,
        revision: state.ledger.revision + 1,
        operations: [...state.ledger.operations, ...req.operations],
      },
    };
  }
  function post(change: Change) {
    commit(change);
    if (change.operations?.length) {
      verifyPending(state, state.ledger.revision / 2);
      const currentPlan = state.record.payload.payments!;
      commit({
        action: "Сверены поступления",
        plans: { [record.id]: reconcilePlan(currentPlan, currentPlan.legacy?.asOf ?? "", true, query.date) },
      });
    }
    verify(state, (state.ledger.revision - 1) / 2);
  }
  post({ plans: { [record.id]: plan }, action: "Этапы и график" });
  const current = () => calculatePayments([state.record], state.ledger.operations, query).contracts[0];
  function receipt(number: string, date: string, amount: number, stageId?: string): Operation {
    const c = current();
    return {
      id: "operation-" + number,
      number,
      date,
      ...parties(c),
      amount,
      confirmation: "Платёжное поручение " + number,
      allocations: suggestAllocations(c, stageId, undefined, amount),
    };
  }
  const first = receipt("001", "2026-12-21", 1_500_000, "stage-1");
  post({ action: "Частичная оплата", operations: arrangeChange("new", first, undefined, first.date) });
  const second = receipt("002", "2026-12-22", 8_500_000);
  assert.deepEqual(
    second.allocations.map((a) => a.amount),
    [2_500_000, 6_000_000],
  );
  post({ action: "Полная оплата", operations: arrangeChange("new", second, undefined, second.date) });
  const original = state.ledger.operations[1];
  const before = structuredClone(state);
  const corrected = {
    ...original,
    id: "corrected",
    amount: 8_000_000,
    reason: "Исправлена сумма",
    allocations: limitAllocations(refundable(original, state.ledger.operations).allocations, 8_000_000),
  };
  const changes = arrangeChange("correct", corrected, original, "2026-12-23");
  assert.deepEqual(state, before, "Preparing a correction must not modify its source");
  post({ action: "Корректировка", operations: changes });
  const replacement = state.ledger.operations[3];
  const refund = {
    ...replacement,
    id: "reversal",
    number: "003",
    reason: "Возврат",
    allocations: refundable(replacement, state.ledger.operations).allocations,
  };
  post({
    action: "Возврат исправленной оплаты",
    operations: arrangeChange("refund", refund, replacement, "2026-12-24"),
  });
  return seed;
}

if (!existsSync(reopened)) {
  const seed = prepare();
  mkdirSync(dir);
  writeFileSync(join(dir, "case.json"), JSON.stringify(seed), { flag: "wx", mode: 0o600 });
} else {
  const states: Saved[] = JSON.parse(readFileSync(reopened, "utf8"));
  assert.equal(states.length, revisionFor(checks.length - 1));
  const reports = join(dir, "reports");
  mkdirSync(reports);
  checks.forEach(([name], i) => {
    const current = revisionFor(i) - 1;
    if (i > 0) verifyPending(states[current - 1], i);
    const report = verify(states[current], i);
    writeFileSync(join(reports, name + ".json"), JSON.stringify(report), { flag: "wx", mode: 0o600 });
  });
  const saved = states.at(-1)!;
  for (const [day, expected] of [
    ["20", 0],
    ["21", 15_000],
    ["22", 100_000],
    ["23", 95_000],
    ["24", 15_000],
  ] as const) {
    const t = calculatePayments([saved.record], saved.ledger.operations, { ...query, date: "2026-12-" + day })
      .totals[0];
    assert.equal(t.paid, expected * 100);
    console.log("Historical cut-off", day, "paid", expected);
  }
}
