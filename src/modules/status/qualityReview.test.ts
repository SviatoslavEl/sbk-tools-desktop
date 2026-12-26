import { describe, expect, it } from "vitest";
import { emptyContract, emptyContractDocument } from "../contracts/types";
import { emptyCompany } from "../contracts/companies";
import { emptyProcurement } from "../procurement/types";
import { emptyStaff, emptyStaffDocument } from "../staff/types";
import type { StoredRecord } from "../../lib/storage";
import {
  analyseQuality,
  applyDecision,
  checkInn,
  classifyNumber,
  decisionFor,
  filterFindings,
  type QualityInput,
  type ReviewLedger,
  type Finding,
} from "./qualityReview";

const row = <T>(id: string, payload: T): StoredRecord<T> => ({
  id,
  payload,
  title: "Тест " + id,
  archived: false,
  createdAt: "2025-01-01",
  updatedAt: "2025-01-02",
});
function sample(): QualityInput {
  const bid = emptyProcurement();
  bid.responsible = "Тендерная группа";
  bid.name = "Учебная заявка";
  bid.experience = [
    {
      sourceId: "c",
      sourceModule: "contract-experience",
      id: "s",
      capturedAt: "2025-01-01",
      title: "Договор",
      snapshot: {},
    },
  ];
  const card = emptyContract();
  card.number = "QA";
  card.performingLegalEntity = "Учебное бюро";
  card.amount = 7.5;
  card.notes = "Цена 7 500 руб. Пункт 7.5. Акт есть в реестре";
  card.paymentStatus = "Полностью оплачено";
  card.paidAmount = 7.5;
  card.startDate = "2024-02-01";
  card.endDate = "2023-02-01";
  card.documents = [
    {
      ...emptyContractDocument(),
      type: "Акт",
      name: "Подтверждение",
      relativePath: "attachments/contract-experience/c/a.pdf",
    },
  ];
  const person = emptyStaff();
  person.documents = [{ ...emptyStaffDocument(), name: "Учебный сертификат" }];
  const company = emptyCompany("2025-01-01", "company");
  company.inn = "1234567890";
  return {
    contracts: [row("c", card)],
    staff: [row("s", person)],
    procurements: [row("p", bid)],
    companies: [company],
    sizes: new Map([[card.documents[0].relativePath!, null]]),
  };
}

describe("manual quality report", () => {
  it("distinguishes confirmed zero from absent data, contradictions, legacy zero and a positive value", () => {
    expect([
      classifyNumber(undefined),
      classifyNumber(0),
      classifyNumber(0, true),
      classifyNumber(-1),
      classifyNumber(1),
    ]).toEqual([
      "Нет сведений",
      "Ноль без подтверждения",
      "Подтверждён ноль",
      "Противоречие",
      "Положительное значение",
    ]);
  });
  it("shows supporting quotes and mismatches, without silently changing old records", () => {
    const input = sample();
    const saved = structuredClone(input);
    const results = analyseQuality(input);
    expect(input).toEqual(saved);
    expect(results.map((f) => f.rule)).toEqual(
      expect.arrayContaining([
        "amount",
        "scale",
        "acceptance",
        "payment",
        "period",
        "disclosure",
        "inn",
        "experience",
        "availability",
        "rate",
        "evidence",
        "validity",
      ]),
    );
    expect(results.find((f) => f.rule === "amount")?.source).toContain("7.5");
    expect(results.find((f) => f.rule === "acceptance")?.source).toContain("Акт есть в реестре");
    expect(results.find((f) => f.rule === "payment")?.source).not.toContain("Акт есть");
    expect(
      filterFindings(results, {
        tool: "contracts",
        level: "Критично",
        entity: "Учебное бюро",
        owner: "Тендерная группа",
        bid: "p",
      }).some((f) => f.rule === "amount"),
    ).toBe(true);
    expect(filterFindings(results, { tool: "staff", bid: "p" })).toHaveLength(0);
  });
  it("never derives acceptance or payment from a comment, a partial act or a missing original", () => {
    const input = sample();
    const c = input.contracts[0].payload;
    c.actsStatus = "Подписаны полностью";
    c.amount = 7500;
    const d = c.documents[0];
    const hash = "a".repeat(64);
    Object.assign(d, {
      checkedHash: hash,
      sha256: hash,
      verifiedAt: "2025-02-05",
      signature: "verified",
      signedBy: "both",
      coveredAmount: 7500,
    });
    const rules = () => analyseQuality(input).map((f) => f.rule);
    expect(rules()).toContain("acceptance");
    input.sizes.set(d.relativePath!, 500);
    d.coveredAmount = 7000;
    expect(rules()).toContain("acceptance");
    d.coveredAmount = 7500;
    expect(rules()).not.toContain("acceptance");
    expect(rules()).toContain("payment");
  });
  it("skips restricted, archived and corrected cards, preserves staff zero flags", () => {
    const input = sample();
    input.companies[0].accessDenied = true;
    input.contracts[0].archived = true;
    input.staff[0].payload.experienceConfirmedZero = true;
    input.staff[0].payload.rateConfirmedZero = true;
    input.staff[0].payload.documents = [];
    const issues = analyseQuality(input);
    expect(issues.some((r) => r.tool === "counterparties" || r.tool === "contracts")).toBe(false);
    expect(issues.some((r) => ["experience", "rate"].includes(r.rule))).toBe(false);
    expect(issues.some((r) => r.tool === "procurement")).toBe(true);
  });
  it("checks duplicate and invalid company identifiers without modifying the directory", () => {
    expect(checkInn("0000000000")).toBe(false);
    expect(checkInn("1234567890")).toBe(false);
    const digits = Array.from({ length: 10 }, (_, i) => "123456789" + i).filter(checkInn);
    expect(digits).toHaveLength(1);
    const input = sample();
    input.companies[0].inn = digits[0];
    input.companies.push({ ...input.companies[0], id: "second" });
    expect(analyseQuality(input).filter((r) => r.rule === "duplicate" && r.tool === "counterparties")).toHaveLength(2);
  });
  it("requires explanations, reopens on expiry and keeps decisions tied to source and dependency revisions", () => {
    const input = sample();
    const find = () => analyseQuality(input).find((f) => f.rule === "amount") as Finding;
    const issue = find();
    const today = "2025-03-01";
    const empty: ReviewLedger = {};
    expect(() => applyDecision(empty, issue, { kind: "rejected", reason: " " }, today)).toThrow();
    expect(() => applyDecision(empty, issue, { kind: "deferred", until: "2020-02-02" }, today)).toThrow();
    const held = applyDecision(empty, issue, { kind: "deferred", until: "2025-03-03" }, today);
    expect(decisionFor(held, issue, today)?.kind).toBe("deferred");
    expect(decisionFor(held, issue, "2025-03-03")).toBeUndefined();
    const accepted = applyDecision(held, issue, { kind: "confirmed" }, today);
    expect(decisionFor(accepted, issue, today)?.kind).toBe("confirmed");
    input.procurements[0].updatedAt = "2025-03-02";
    expect(decisionFor(accepted, find(), today)).toBeUndefined();
    input.procurements[0].updatedAt = "2025-01-02";
    input.contracts[0].updatedAt = "2025-03-02";
    expect(decisionFor(accepted, find(), today)).toBeUndefined();
    expect(empty).toEqual({});
  });
});

it("reopens a reviewed attachment when its observed availability or size changes without a card edit", () => {
  const input = sample();
  const document = input.contracts[0].payload.documents[0];
  document.sizeBytes = 90;
  const find = () => analyseQuality(input).find(item => item.tool === "contracts" && item.rule === "evidence")!;
  const today = "2026-01-01";
  const missing = applyDecision({}, find(), { kind: "confirmed" }, today);
  expect(decisionFor(missing, find(), today)).toBeDefined();
  input.sizes.set(document.relativePath!, 40);
  expect(find().source).toContain("Размер файла");
  expect(decisionFor(missing, find(), today)).toBeUndefined();
  const incomplete = applyDecision(missing, find(), { kind: "confirmed" }, today);
  input.sizes.set(document.relativePath!, 41);
  expect(decisionFor(incomplete, find(), today)).toBeUndefined();
});
