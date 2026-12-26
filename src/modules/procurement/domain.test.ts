import { describe, expect, it } from "vitest";
import { applicationCompleteness, buildRebidSteps, calculateGoNoGo, cashFlowSummary, complianceSummary, confirmGoNoGo, detectContractRisks, markSignificantChange, procurementWarnings, replaceDocumentVersion, resourceConflicts, scenarioFinancials, suggestedExperience, suggestedTeam } from "./domain";
import { emptyContract } from "../contracts/types";
import { emptyStaff, emptyStaffDocument, emptyOrganizationalAssignment } from "../staff/types";
import { emptyChecklist, emptyProcurement, emptyRequirement, emptyScenario } from "./types";

import { calculate } from "../calculator/engine";
import { initialCalculatorData } from "../calculator/types";

describe("procurement domain", () => {
  it.each([500, 101, -1, NaN, Infinity])("excludes invalid weight %s before scoring, confirming or submitting", (weight) => {
    const item = emptyProcurement();
    item.goNoGoCriteria = [
      { ...item.goNoGoCriteria[0], blocking: false, status: "Соответствует", weight: 100 },
      { ...item.goNoGoCriteria[1], blocking: false, status: "Не соответствует", weight: 90 },
    ];
    expect(calculateGoNoGo(item.goNoGoCriteria).score).toBeCloseTo(52.63);
    item.goNoGoCriteria[0].weight = weight;
    const invalid = calculateGoNoGo(item.goNoGoCriteria);
    expect(invalid.decision).toBe("Решение не принято");
    expect(invalid.issue).toContain("от 0 до 100");
    expect(() => confirmGoNoGo(item, "Участвовать", "Автор", "")).toThrow("вес критерия");
    expect(procurementWarnings(item)).toContain(invalid.issue);
    expect(applicationCompleteness(item).blockers).toContain(invalid.issue);
  });

  it.each([{ partnerShare: 101 }, { customerPriceGross: -1 }, { directCosts: -1 }, { vatRate: NaN }])("blocks invalid scenario inputs %j", (change) => {
    const scenario = { ...emptyScenario(), ...change };
    expect(() => scenarioFinancials(scenario)).toThrow();
    const item = { ...emptyProcurement(), participationScenarios: [scenario] };
    expect(procurementWarnings(item).some((message) => message.includes(scenario.name))).toBe(true);
    expect(applicationCompleteness(item).blockers.some((message) => message.includes(scenario.name))).toBe(true);
  });

  it("calculates rebid loss on net revenue, consistently with the calculator", () => {
    const step = buildRebidSteps(1_220_000, 1_100_000, 1, 1, "any-price", 22)[0];
    const result = calculate({ ...initialCalculatorData, mode: "price-to-margin", proposedPrice: 1_220_000, expenses: [], cost: 1_100_000, priceVatRate: 22 });
    expect(result.profit).toBeCloseTo(-100_000);
    expect(step).toMatchObject({ price: 1_220_000, profit: -100_000, margin: -10, loss: true });
    expect(step.profit).toBeCloseTo(result.profit);
  });

  it.each([
    [5, 8, 650_000.33],
    [33, 2, 670_000.34],
    [2.5, 15, 650_000.33],
  ])("rounds a half-kopeck up after %s%% steps, on step %s", (percent, count, price) => {
    const steps = buildRebidSteps(1_000_000.5, 300_000, count, percent, "any-price", 22);
    const step = steps[count - 1];
    expect(step.price).toBe(price);
    const result = calculate({ ...initialCalculatorData, mode: "price-to-margin", proposedPrice: price, expenses: [], cost: 300_000, priceVatRate: 22 });
    expect(step.profit).toBe(result.profit);
    expect(step.margin).toBeCloseTo(result.margin, 10);
  });

  it("never rounds a ceiling above the NMC and settles a half-kopeck cost consistently", () => {
    const [first, second] = buildRebidSteps(100.009, 1.005, 2, 50, "any-price", 0);
    expect(first).toMatchObject({ price: 100, profit: 98.99 });
    expect(second).toMatchObject({ price: 50, profit: 48.99 });
  });

  it("keeps unique decreasing monetary steps under the ceiling and stops at the applicable floor", () => {
    expect(() => buildRebidSteps(1_000_000, 950_000, 3, 1, "comfort", 0)).toThrow("выше НМЦ");
    expect(() => buildRebidSteps(1_000_000, 900_000, 3, 1, "working-minimum", 22)).toThrow("выше НМЦ");
    expect(buildRebidSteps(100, 80, 3, 10, "comfort", 0).map((step) => step.price)).toEqual([100, 92]);
    expect(buildRebidSteps(1_000, 0, 6, 40, "any-price", 22).map((step) => step.price)).toEqual([1000, 600, 200]);
    expect(buildRebidSteps(0.03, 0, 6, 0.1, "any-price", 0).map((step) => step.price)).toEqual([0.03]);
    expect(buildRebidSteps(150, 100, 6, 10, "comfort", 22).map((step) => step.price)).toEqual([150, 140.3]);
  });

  it("suggests only relevant records that may be disclosed while leaving final choice to UI", () => {
    const item = { ...emptyProcurement(), subject: "Проектирование энергетических объектов", submissionDeadline: "2026-09-01" };
    const contracts = [
      { id: "allowed", payload: { ...emptyContract(), subject: "Проектирование энергетических объектов", disclosureAllowed: true, discloseCustomer: true, discloseNumber: true, discloseAmount: true, discloseSubject: true } },
      { id: "private", payload: { ...emptyContract(), subject: "Проектирование энергетических объектов", disclosureAllowed: false } },
    ];
    const candidate={...emptyStaff(),availableFrom:"2026-01-01",organizationalAssignments:[{...emptyOrganizationalAssignment(),legalEntity:"Пример",status:"Работает" as const,startDate:"2020-01-01"}]};
    const staff = [
      { id: "engineer", payload: { ...candidate, skills: ["проектирование", "энергетика"], disclosureAllowed: true, availableTo: "2026-12-31" } },
      { id: "busy", payload: { ...candidate, skills: ["проектирование"], disclosureAllowed: true, availableTo: "2026-08-01" } },
    ];
    expect(suggestedExperience(item, contracts)).toEqual(["allowed"]);
    expect(suggestedTeam(item, staff)).toEqual(["engineer"]);
  });

  it("finds CISA in valid staff documents, excluding unrelated, expired and private credentials", () => {
    const item = { ...emptyProcurement(), subject: "Проверка", submissionDeadline: "2026-12-01",
      requirements: [{ ...emptyRequirement(), text: "Действующий сертификат CISA" }] };
    const certificate = { ...emptyStaffDocument("certificate"), name: "Сертификат CISA", issuedDate: "2026-01-01", expiresDate: "2026-12-01",
      issuer:"ISACA", relativePath:"attachments/staff/qa/a.pdf",sha256:"a".repeat(64),verifiedOn:"2026-11-01",verificationSource:"Учебная карточка" };
    const person = { ...emptyStaff(), disclosureAllowed: true, availableFrom:"2026-01-01",availableTo:"2026-12-31",
      organizationalAssignments:[{...emptyOrganizationalAssignment(),legalEntity:"Пример",status:"Работает" as const,startDate:"2020-01-01"}] };
    expect(suggestedTeam(item, [
      { id: "valid", payload: { ...person, documents: [certificate] } },
      { id: "unrelated", payload: { ...person, documents: [{ ...certificate, name: "Сертификат CISSP" }] } },
      { id: "expired-at-submission", payload: { ...person, documents: [{ ...certificate, expiresDate: "2026-11-30" }] } },
      { id: "not-yet-issued", payload: { ...person, documents: [{ ...certificate, issuedDate: "2026-11-30" }] } },
      { id: "private", payload: { ...person, disclosureAllowed: false, documents: [certificate] } },
    ], "2026-11-22")).toEqual(["valid"]);
  });

  it("lets a complete commercial request without a set price through readiness only after explicit selection", () => {
    const base = emptyProcurement();
    const item = { ...base, name: "Запрос цены", applicantId:"qa", customer: "Заказчик", subject: "Работы", submissionDeadline: "2026-12-01",
      requirements: [{ ...emptyRequirement(), text: "Согласие", source:"п. 1",evidence:"Бланк", status: "Подтверждено" as const }],
      checklist: [{ ...emptyChecklist(), text: "Дополнительный документ", mandatory: false }],
      goNoGoCriteria: base.goNoGoCriteria.map((row) => ({ ...row, status: "Соответствует" as const })),
      goNoGoDecision: { ...base.goNoGoDecision, confirmed: "Участвовать" as const, author: "Автор", decidedAt: "2026-11-22", inputRevision: base.revision },
    };
    expect(applicationCompleteness(item)).toMatchObject({ ready: false, blockers: [expect.stringContaining("НМЦ")] });
    expect(applicationCompleteness({ ...item, nmcNotRequired: true })).toMatchObject({ ready: true, blockers: [] });
    for (const nmc of [-1, Number.NaN, 100]) {
      expect(applicationCompleteness({ ...item, nmcNotRequired: true, nmc }).ready).toBe(false);
    }
  });

  it("collects compliance gaps and questions", () => {
    const gap = { ...emptyRequirement(), text: "Лицензия" };
    const question = { ...emptyRequirement(), text: "Опыт", status: "Требует уточнения" as const, question: "Какой период?" };
    expect(complianceSummary([gap, question])).toMatchObject({ confirmed: 0, total: 2, questions: ["Какой период?"] });
  });

  it("finds contradictory deadlines and partner shares", () => {
    const item = { ...emptyProcurement(), name: "Тест", customer: "Заказчик", subject: "Услуги", nmc: 1, questionDeadline: "2026-02-02", submissionDeadline: "2026-02-01", partners: [{ id: "1", name: "П", role: "", workShare: 101, responsibility: "" }] };
    expect(procurementWarnings(item, new Date("2026-01-01"))).toHaveLength(2);
  });

  it("reports an invalid scenario VAT rate without allowing it to reach rendering", () => {
    const item = emptyProcurement();
    item.name = "Тест";
    item.customer = "Заказчик";
    item.subject = "Услуги";
    item.nmc = 1;
    item.participationScenarios = [{ ...emptyScenario(), id: "vat", name: "Ошибка НДС", vatRate: 101 }];
    expect(procurementWarnings(item)).toContain("Ставка НДС сценария «Ошибка НДС» должна быть от 0 до 100%.");
    expect(() => scenarioFinancials(item.participationScenarios[0])).toThrow("Ставка НДС должна быть от 0 до 100%.");
  });

  it("does not allow a positive Go/No-Go decision while a blocking criterion fails", () => {
    const item = emptyProcurement();
    expect(calculateGoNoGo(item.goNoGoCriteria).decision).toBe("Решение не принято");
    const criteria = item.goNoGoCriteria.map((criterion) => ({ ...criterion, status: criterion.code === "licenses" ? "Не соответствует" as const : "Соответствует" as const }));
    expect(calculateGoNoGo(criteria)).toMatchObject({ decision: "Не участвовать", blockingFailure: true });
    const confirmed = confirmGoNoGo({ ...item, goNoGoCriteria: criteria }, "Не участвовать", "Иванов", "Нет лицензии", new Date("2026-08-26T10:00:00Z"));
    expect(confirmed.goNoGoDecision).toMatchObject({ author: "Иванов", inputRevision: 1, requiresReview: false });
    expect(markSignificantChange(confirmed).goNoGoDecision.requiresReview).toBe(true);
  });

  it("marks evidence stale after a document replacement", () => {
    const item = emptyProcurement();
    item.requirements = [{ ...emptyRequirement(), text: "Требование", evidenceLinks: [{ id: "e1", kind: "Документ", documentId: "doc", versionId: "v1", sourceSha256: "old", capturedAt: "2026-01-01", capturedBy: "Иванов", stale: false }] }];
    item.documentVersions = [{ documentId: "doc", versionId: "v1", fileName: "old.pdf", mimeType: "application/pdf", sizeBytes: 1, sha256: "old", source: "Заказчик", addedAt: "2026-01-01", extractionEngineVersion: "1", processingStatus: "Обработан", warnings: [], extractedText: "", fragments: [] }];
    const replaced = replaceDocumentVersion(item, { ...item.documentVersions[0], versionId: "v2", fileName: "new.pdf", sha256: "new" });
    expect(replaced.requirements[0].evidenceLinks[0].stale).toBe(true);
    expect(replaced.documentVersions[1].supersedesVersionId).toBe("v1");
  });

  it("calculates cash gap and participation economics deterministically", () => {
    const flow = cashFlowSummary([
      { id: "2", date: "2026-02-01", title: "Оплата", category: "Платёж заказчика", amount: 150, confirmed: true },
      { id: "1", date: "2026-01-01", title: "Подрядчик", category: "Подрядчик", amount: -100, confirmed: true },
    ]);
    expect(flow).toMatchObject({ maximumCashGap: 100, maximumCashGapDate: "2026-01-01", closingBalance: 50 });
    const finance = scenarioFinancials({ id: "s", name: "Самостоятельно", model: "Самостоятельно", customerPriceGross: 122, vatRate: 22, directCosts: 60, overheadCosts: 10, financingCosts: 5, partnerShare: 0, minimumPrice: 100, selected: true });
    expect(finance).toMatchObject({ priceNet: 100, outputVat: 22, fullCosts: 75, profit: 25, margin: 25, headroom: 22 });
  });

  it("detects resource conflicts, contractual rules and incomplete application", () => {
    expect(resourceConflicts([
      { id: "a", staffSnapshotId: "employee", title: "Проект 1", role: "Инженер", startDate: "2026-01-01", endDate: "2026-02-01", loadPercent: 60, availabilityConfirmed: true },
      { id: "b", staffSnapshotId: "employee", title: "Проект 2", role: "Инженер", startDate: "2026-01-15", endDate: "2026-03-01", loadPercent: 60, availabilityConfirmed: false },
    ])).toHaveLength(1);
    expect(detectContractRisks("Заказчик вправе изменить объём. Оплата через 120 календарных дней.").map((risk) => risk.ruleId)).toEqual(["unilateral-scope", "payment-delay"]);
    const item = emptyProcurement(); item.checklist = [{ id: "c", text: "КП", done: false, responsible: "", dueDate: "", mandatory: true, fileVersionId: "", validation: "", approvedBy: "" }];
    expect(applicationCompleteness(item)).toMatchObject({ ready: false, missing: ["КП"] });
  });
});
