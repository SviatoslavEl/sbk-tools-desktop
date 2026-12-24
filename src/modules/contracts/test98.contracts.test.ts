import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ContractReadCard } from "./RegistryReadCard";
import { AmountSummary } from "./ExperienceControls";
import { reconcileContract } from "./SourceReconciliation";
import { describe, it, expect } from "vitest";
import { contractEvidence, experienceAmount, groupExperience } from "./evidence";
import { contractAmountText } from "./contractAmount";
import { contractBalance, contractChecks } from "./validation";
import {
  contractReportRow,
  mapContracts,
  mergeContractImportUpdate,
  normalizeContractData,
} from "./Contracts";
import { amountSearchText, compareContractAmount } from "./selection";
import { matchTerms } from "../search/terms";
import { checkedRecords, buildSelectionReport } from "./selectionReport";
import { calculateSelection, type SelectionRules } from "./selectionResult";
import { canDiscloseDocument } from "./evidence";
import { initialFilters, matchEvidenceFilters } from "./ExperienceControls";
import { emptyContract, type ContractData, type ContractDocument } from "./types";

export function file(
  id: string,
  type: ContractDocument["type"],
  value?: number,
  extra: Partial<ContractDocument> = {},
): ContractDocument {
  const sha256 = [...id]
    .map((x) => x.charCodeAt(0).toString(16))
    .join("")
    .padEnd(64, "0");
  return {
    id,
    type,
    name: id,
    comment: "",
    relativePath: "attachments/" + id + ".pdf",
    sha256,
    checkedHash: sha256,
    verifiedAt: "2026-01-03",
    signature: "edo",
    signedBy: "both",
    coveredAmount: value,
    releaseApproved: true,
    ...extra,
  };
}
export function deal(id: string, amount: number, extra: Partial<ContractData> = {}) {
  const payload: ContractData = {
    ...emptyContract(),
    number: id,
    performingLegalEntityId: "p",
    customerCompanyId: "c",
    customer: "Тест",
    subject: "Услуги",
    stage: "Выполнен",
    amount,
    currency: "RUB",
    taxBase: "gross",
    checkedAmount: true,
    disclosureAllowed: true,
    discloseFiles: true,
    discloseNumber: true,
    discloseAmount: true,
    discloseCustomer: true,
    discloseSubject: true,
    date: "2024-06-01",
    documents: [file("C" + id, "Договор"), file("A" + id, "Акт", amount)],
    ...extra,
  };
  return { id, payload };
}
export function parts() {
  return ["a", "b"].flatMap((frameId) =>
    ["1", "2"].map((assignmentId) => {
      const id = frameId + assignmentId,
        amount = assignmentId === "1" ? 1500000 : 1000000;
      return deal(id, amount, {
        assignmentId,
        frameId,
        documents: [
          file("C" + id, "Договор"),
          file("Т" + id, "ТЗ", undefined, { assignmentId }),
          file("A" + id, "Акт", amount, { assignmentId }),
        ],
      });
    }),
  );
}
export function stageSample() {
  return deal("24/24-cs", 1950000, {
    frameId: "frame",
    documents: [
      file("Д", "Договор"),
      file("102", "Акт", 1068000, { assignmentId: "1", milestoneId: "1" }),
      file("92", "Акт", 492000, { assignmentId: "1", milestoneId: "2" }),
      file("103", "Акт", 390000, { assignmentId: "2" }),
    ],
  });
}
describe("test.98 воспроизведение", () => {
  it("1. Запрет раскрытия не скрывает пропуски", () => {
    const c = deal("01", 100, { documents: [], disclosureAllowed: false }).payload;
    expect(matchEvidenceFilters(c, { ...initialFilters, ready: "Нужен документ", permission: "no" })).toBe(
      true,
    );
    expect(
      matchEvidenceFilters(
        { ...c, documents: [file("a", "Акт", 100, { signature: "scan" })] },
        { ...initialFilters, ready: "Нужна проверка" },
      ),
    ).toBe(true);
  });
  it("2. Условие по дате подписи не использует дату акта", () => {
    const c = deal("23/24-cs", 2512032).payload;
    Object.assign(c.documents[1], {
      actDate: "2024-12-23",
      customerSignedAt: "2024-12-24",
      signatureSource: "ЭДО 120",
    });
    expect(
      matchEvidenceFilters(c, { ...initialFilters, dateBasis: "act", from: "2024-12-24", to: "2024-12-24" }),
    ).toBe(true);
  });
  it("3. Валюта исходной суммы и неизвестная валюта", () => {
    expect(contractAmountText(40000, "column", "BYN")).toContain("BYN");
    expect(experienceAmount(deal("X", 10000, { currency: "" }).payload)).toBeNull();
  });
  it("8. Подтверждённые части проверяются повторно", () => {
    const all = parts();
    for (const c of [all[1], all[3]]) c.payload.documents.pop();
    const ready = all.filter((x) => contractEvidence(x.payload).ready);
    expect(groupExperience(ready, "contract", "full", { minAmount: 2000000 })).toMatchObject({
      count: 0,
      total: 0,
    });
  });
  it("12. Неизвестная база НДС не отменяет проверенный договор", () => {
    expect(
      groupExperience([deal("A", 1950000), deal("B", 1992000, { taxBase: undefined })], "contract"),
    ).toMatchObject({ count: 1, total: 1950000, excluded: ["B"] });
  });
  it("13. Документы с заданиями и этапами учитываются у родителя", () => {
    expect(contractEvidence(stageSample().payload)).toMatchObject({
      accepted: true,
      acceptedAmount: 1950000,
    });
  });
  it("14. Учитывается выбранная доля", () => {
    expect(
      contractReportRow(deal("14", 2000000, { ourShareAmount: 800000 }).payload, "ourShare").amountValue,
    ).toBe(800000);
  });
  it("22. Действующая цена учитывает соглашение", () => {
    const c = deal("22", 420000, { adjustedAmount: 427000, paidAmount: 427000 }).payload;
    expect(contractBalance(c)).toEqual({ outstanding: 0, overpayment: 0 });
    expect(contractChecks(c).find((x) => x.code === "overpayment")).toBeUndefined();
  });
});

const rules: SelectionRules = {
  unit: "contract",
  minAmount: 2000000,
  totalThreshold: 3000000,
  taxBase: "gross",
};
const day = "2024-12-24";
const stamp = { customerSignedAt: day, signatureSource: "Проверка ЭДО", actDate: "2024-12-23" };
const byn = () =>
  deal("294-2/23", 40000, { currency: "BYN", fxRate: 29.0017, fxDate: day, fxSource: "Тестовый курс" });
const asStored = (r: ReturnType<typeof deal>) => ({
  ...r,
  archived: false,
  createdAt: day,
  updatedAt: day,
  title: r.id,
});
describe("test.98 отчётные примеры и отрицательные случаи", () => {
  it("1. Из 122 договоров 63 выполнены без подтверждения, обе причины доступны", () => {
    const all = Array.from(
      { length: 122 },
      (_, i) =>
        deal("QA-" + i, 100, { stage: i < 78 ? "Выполнен" : "Исполняется", disclosureAllowed: false })
          .payload,
    );
    all.slice(15).forEach((c) => c.documents.pop());
    const filtered = all.filter(
      (c) => c.stage === "Выполнен" && matchEvidenceFilters(c, { ...initialFilters, acts: "no" }),
    );
    expect(filtered).toHaveLength(63);
    for (const c of filtered) {
      expect(
        matchEvidenceFilters(c, {
          ...initialFilters,
          missing: "yes",
          permission: "no",
          ready: "Нельзя раскрывать",
        }),
      ).toBe(true);
      expect(contractEvidence(c)).toMatchObject({ accepted: false, complete: false, missingAmount: 100 });
      expect(c.stage).toBe("Выполнен");
    }
    const a = all[0];
    expect(contractEvidence(a)).toMatchObject({
      accepted: true,
      ready: false,
      fieldsAllowed: false,
      filesAllowed: true,
      missingAmount: 0,
    });
    expect(canDiscloseDocument(a, a.documents[1])).toBe(false);
    expect(contractEvidence({ ...a, checkedAmount: false, amount: 0 }).missingAmount).toBeNull();
    a.disclosureAllowed = true;
    a.documents[1].releaseApproved = false;
    expect(contractEvidence(a)).toMatchObject({
      fieldsAllowed: true,
      filesAllowed: false,
      accepted: true,
      ready: false,
    });
    expect(matchEvidenceFilters(a, { ...initialFilters, filePermission: "no", permission: "yes" })).toBe(
      true,
    );
  });
  it.each(["Акт", "УПД"] as const)(
    "2. %s · границы, основание даты, источник и недатированная приёмка",
    (type) => {
      const c = deal("23/24-cs", 2512032).payload;
      const d = file("120", type, 2512032, stamp);
      c.documents[1] = d;
      const match = (from: string, to: string, dateBasis = "act") =>
        matchEvidenceFilters(c, { ...initialFilters, from, to, dateBasis });
      expect(match(day, day)).toBe(true);
      expect(match(day, day, "actDate")).toBe(false);
      expect(match(day, "2026-12-24")).toBe(true);
      expect(match("2024-12-23", day)).toBe(true);
      expect(match("2024-12-23", "2024-12-23")).toBe(false);
      expect(match("2024-12-25", "2024-12-25")).toBe(false);
      d.customerSignedAt = "";
      expect(match(day, day)).toBe(false);
      expect(contractEvidence(c).accepted).toBe(true);
      expect(contractEvidence(c).reasons.join(" ")).toContain("Дата подписи не подтверждена");
      d.customerSignedAt = day;
      d.signatureSource = "";
      expect(match(day, day)).toBe(false);
      d.signatureSource = "ЭДО";
      d.signature = "scan";
      expect(match(day, day)).toBe(false);
    },
  );
  it("2. Несколько актов, отбор этапа вместо последнего произвольного документа", () => {
    const r = stageSample();
    r.payload.documents
      .slice(1)
      .forEach((d, i) => Object.assign(d, { ...stamp, customerSignedAt: i ? "2025-01-03" : day }));
    expect(matchEvidenceFilters(r.payload, { ...initialFilters, dateBasis: "act", from: day, to: day })).toBe(
      true,
    );
    expect(
      matchEvidenceFilters(r.payload, { ...initialFilters, dateBasis: "completion", from: day, to: day }),
    ).toBe(false);
    const scoped: SelectionRules = {
      unit: "assignment",
      amountBasis: "accepted",
      dateBasis: "act",
      endDateFrom: day,
      endDateTo: day,
    };
    expect(calculateSelection([r], scoped)).toMatchObject({ total: 1068000, count: 1 });
    expect(calculateSelection([r], { ...scoped, dateBasis: "completion" })).toMatchObject({ total: 0 });
  });
  it("3. BYN, котировка, поиск, сортировка, фильтр и рублёвый эквивалент", () => {
    const c = byn().payload,
      missing = deal("454-1/23", 10000, { currency: "BYN" }).payload;
    expect(experienceAmount(c)).toBe(116006800);
    expect(experienceAmount({ ...c, fxRate: 2900.17, fxUnits: 100 })).toBe(116006800);
    expect(experienceAmount({ ...c, fxDirection: "unitPerRub", fxRate: 2, fxUnits: 100 })).toBe(200000000);
    for (const state of [
      { fxRate: 0 },
      { fxRate: -1 },
      { fxUnits: 0 },
      { fxDate: "" },
      { fxSource: "" },
      { currency: "" },
    ])
      expect(experienceAmount({ ...c, ...state })).toBeNull();
    expect(experienceAmount(missing)).toBeNull();
    expect(matchEvidenceFilters(missing, { ...initialFilters, min: "9000" })).toBe(false);
    expect(matchEvidenceFilters(c, { ...initialFilters, min: "1160068", max: "1160068" })).toBe(true);
    expect(compareContractAmount(c, deal("rub", 1000000).payload)).toBeGreaterThan(0);
    expect(compareContractAmount(c, missing)).toBeLessThan(0);
    for (const q of ["40000", "40 000 BYN", "1160068"])
      expect(matchTerms(q, amountSearchText(c)).kind).toBe("exact");
    const legacy = { ...c };
    delete legacy.currency;
    expect(experienceAmount(normalizeContractData(legacy))).toBeNull();
  });
  it("3. Импорт бережёт валюту и не переиспользует котировку при смене", () => {
    const mapping = { amount: 0, currency: 1, fxDate: 2, fxRate: 3, fxSource: 4 } as Parameters<
      typeof mapContracts
    >[1];
    const [c, second, legacy] = mapContracts(
      [["40 000", "BYN", day, "29,0017", "Тест"], ["10 000 BYN"], ["10 000"]],
      mapping,
    );
    expect(experienceAmount(c)).toBe(116006800);
    expect(second.currency).toBe("BYN");
    expect(experienceAmount(legacy)).toBeNull();
    const [negative, notPrice] = mapContracts([["−40 000 BYN"], ["ТЗ № 4400"]], mapping);
    expect(experienceAmount(negative)).toBeNull();
    expect(experienceAmount(notPrice)).toBeNull();
    const [labelled, conflict] = mapContracts([["10 000"], ["10 000 BYN"]], mapping, "", "", [
      "Стоимость договора, руб",
    ]);
    expect(labelled.currency).toBe("RUB");
    expect(conflict.currency).toBe("");
    const update = mergeContractImportUpdate(c, { ...second, currency: "USD" }, { currency: 1 } as Parameters<
      typeof mapContracts
    >[1]);
    expect(update.currency).toBe("USD");
    expect(update.fxRate).toBeUndefined();
  });
  it("2. Недатированный акт не подменяет дату и не исключает датированный этап", () => {
    const r = stageSample();
    Object.assign(r.payload.documents[1], stamp);
    const filter: SelectionRules = {
      unit: "milestone",
      amountBasis: "accepted",
      dateBasis: "act",
      endDateFrom: day,
      endDateTo: day,
    };
    expect(calculateSelection([r], filter)).toMatchObject({ total: 1068000, count: 1 });
    expect(calculateSelection([r], { ...filter, amountBasis: "full" })).toMatchObject({ total: 0, count: 0 });
    expect(calculateSelection([r], { ...filter, dateBasis: "completion" })).toMatchObject({
      total: 0,
      count: 0,
    });
    expect(contractEvidence(r.payload, filter).reasons.join(" ")).toContain("Дата подписи не подтверждена");
  });
  it("3. Видимый реестр и карточка сохраняют валюту, обмен с 1С сбрасывает старую котировку", () => {
    const a = byn(),
      b = deal("454-1/23", 10000, { currency: "BYN" });
    for (const entry of [a, b]) {
      const cell = renderToStaticMarkup(createElement(AmountSummary, { item: entry.payload })).replace(
        /\s/g,
        "",
      );
      const card = renderToStaticMarkup(
        createElement(ContractReadCard, { record: asStored(entry), onClose: () => undefined }),
      ).replace(/\s/g, "");
      for (const html of [cell, card]) {
        expect(html).toContain(entry.payload.amount + "BYN");
        expect(html).not.toContain(entry.payload.amount + "₽");
        expect(html).toContain(entry === a ? "1160068,00₽" : "Эквивалентнеподтверждён");
      }
    }
    const now = reconcileContract(a.payload, { currency: "usd" }, ["currency"], "Тест");
    expect(now).toMatchObject({ currency: "USD", checkedAmount: false, fxRate: undefined });
    expect(() =>
      reconcileContract(a.payload, { currency: "usd", amount: "100 BYN" }, ["currency"], "Тест"),
    ).toThrow(/валюту/);
  });
  it("12. Смешанные цены одного договора требуют сверки НДС даже при прохождении минимума", () => {
    const [a, b] = parts();
    b.payload.taxBase = undefined;
    expect(
      calculateSelection([a, b], { unit: "contract", taxBase: "gross", minAmount: 500000 }),
    ).toMatchObject({ total: 1500000, count: 1, needsTaxReview: true });
    expect(buildSelectionReport([a, b], { unit: "contract", taxBase: "gross" }).data.criteria).toContain(
      "сверка НДС",
    );
    expect(contractEvidence(b.payload).ready).toBe(false);
  });
  it("13. Привязка одного хеша к разным ТЗ не удваивает сумму", () => {
    const [a, b] = parts();
    b.payload.amount = a.payload.amount;
    b.payload.documents[2] = { ...a.payload.documents[2], assignmentId: b.payload.assignmentId };
    expect(calculateSelection([a, b], { unit: "assignment" })).toMatchObject({ total: 0, count: 0 });
  });
  it("22. Изменённая цена требует сверки, платёжный документ сверяется отдельно", () => {
    const row = deal("22", 420000, { adjustedAmount: 427000, paidAmount: 427000, checkedAmount: false });
    row.payload.documents[1].coveredAmount = 427000;
    expect(calculateSelection([row], { unit: "contract" }).total).toBe(0);
    row.payload.checkedAmount = true;
    expect(calculateSelection([row], { unit: "contract" }).total).toBe(427000);
    expect(calculateSelection([row], { unit: "contract", amountBasis: "paid" }).total).toBe(0);
    row.payload.documents.push(file("Pay", "Платёж", 427000));
    expect(contractEvidence(row.payload).paid).toBe(true);
    expect(calculateSelection([row], { unit: "contract", amountBasis: "paid" }).total).toBe(427000);
  });
  it("8. Ручной выбор, подтверждение, порог единицы и совокупность", () => {
    const all = parts();
    const incomplete = structuredClone(all);
    incomplete[1].payload.documents.pop();
    incomplete[3].payload.documents.pop();
    expect(calculateSelection(incomplete, rules)).toMatchObject({
      count: 0,
      total: 0,
      beforeThreshold: 3000000,
      meets: false,
    });
    expect(calculateSelection(all, rules)).toMatchObject({ count: 2, total: 5000000, meets: true });
    const less = calculateSelection(all.slice(0, 3), rules, all);
    expect(less).toMatchObject({ count: 1, total: 2500000, beforeThreshold: 4000000, meets: false });
    expect(less.reasons.get("b1")?.join(" ").replace(/\s/gu, "")).toContain("500000");
    expect(calculateSelection(all, { ...rules, requiredCount: 3 }).meets).toBe(false);
    expect(calculateSelection([], rules).meets).toBe(false);
  });
  it.each([
    [2000000, false, 0, false, 1],
    [2000000, true, 0, false, 0],
    [1999999.99, false, 0, false, 0],
    [2000000.01, true, 0, false, 1],
    [2000000, false, 2000000, true, 0],
    [2000000, false, 2000000, false, 1],
    [2000000.01, false, 2000000, false, 0],
  ] as const)(
    "8. Границы цены %s / строго %s / максимум %s / строго %s",
    (n, strict, maxAmount, strictMax, count) => {
      expect(calculateSelection([deal("A", n)], { ...rules, strict, maxAmount, strictMax }).count).toBe(
        count,
      );
    },
  );
  it("12. НДС не суммируется между несовместимыми группами", () => {
    const a = deal("a", 1950000),
      b = deal("b", 1992000, { taxBase: undefined });
    const scope: SelectionRules = { unit: "contract", taxBase: "gross" };
    expect(calculateSelection([a, b], scope)).toMatchObject({
      count: 1,
      total: 1950000,
      needsTaxReview: true,
    });
    b.payload.taxBase = "gross";
    expect(calculateSelection([a, b], scope)).toMatchObject({
      count: 2,
      total: 3942000,
      needsTaxReview: false,
    });
    for (const base of ["net", "exempt"] as const) {
      b.payload.taxBase = base;
      expect(calculateSelection([a, b], scope)).toMatchObject({
        count: 1,
        total: 1950000,
        needsTaxReview: true,
      });
      expect(calculateSelection([a, b], { unit: "contract" })).toMatchObject({ count: 0, total: 0 });
    }
    b.payload.taxBase = undefined;
    a.payload.taxBase = undefined;
    expect(calculateSelection([a, b], { unit: "contract" }).total).toBe(0);
  });
  it("13. Разбивка на задания при одной карточке и при дочерних, неполное покрытие", () => {
    const row = stageSample(),
      docs = row.payload.documents;
    const tasks = [
      ["1", 1560000],
      ["2", 390000],
    ] as const;
    const children = tasks.map(([assignmentId, value]) =>
      deal("T" + assignmentId, value, {
        frameId: "frame",
        assignmentId,
        documents: [
          docs[0],
          file("ТЗ" + assignmentId, "ТЗ", undefined, { assignmentId }),
          ...docs.filter((d) => d.assignmentId === assignmentId),
        ],
      }),
    );
    for (const records of [[row], [row, ...children]]) {
      expect(calculateSelection(records, { unit: "contract" })).toMatchObject({ total: 1950000, count: 1 });
      expect(calculateSelection(records, { unit: "assignment" }).groups.map((x) => x.total)).toEqual([
        1560000, 390000,
      ]);
    }
    expect(calculateSelection([row], { unit: "contract" }, [row, ...children]).count).toBe(0);
    docs.pop();
    expect(contractEvidence(row.payload)).toMatchObject({
      accepted: false,
      missingAmount: 390000,
      acceptedAmount: 1560000,
    });
  });
  it("13. Дубль, замена акта, конфликт и запрет передачи версии", () => {
    const a = deal("N", 500);
    const d = a.payload.documents[1];
    d.documentNumber = "77";
    a.payload.documents.push({ ...d, id: "copy" });
    expect(contractEvidence(a.payload).acceptedAmount).toBe(500);
    a.payload.documents.pop();
    const newer = file("new", "Акт", 500, { documentNumber: "77" });
    a.payload.documents.push(newer);
    expect(contractEvidence(a.payload).accepted).toBe(false);
    newer.replacesId = d.id;
    expect(contractEvidence(a.payload).acceptedAmount).toBe(500);
    expect(canDiscloseDocument(a.payload, d)).toBe(false);
    newer.releaseApproved = false;
    expect(contractEvidence(a.payload)).toMatchObject({ accepted: true, ready: false });
    expect(calculateSelection([a], { unit: "contract" }).total).toBe(0);
  });
  it("13. Один акт на разные этапы, одинаковые ТЗ разных договоров, повтор файла", () => {
    const a = deal("N", 500),
      b = deal("B", 500);
    const d = a.payload.documents[1];
    d.allocations = [
      { assignmentId: "1", milestoneId: "1", amount: 200 },
      { assignmentId: "1", milestoneId: "2", amount: 300 },
    ];
    b.payload.documents[1].assignmentId = "1";
    expect(calculateSelection([a, b], { unit: "assignment" })).toMatchObject({ count: 2, total: 1000 });
    expect(calculateSelection([a], { unit: "milestone" })).toMatchObject({ count: 2, total: 500 });
    d.allocations[0].amount = 201;
    expect(contractEvidence(a.payload).accepted).toBe(false);
    d.allocations[0].amount = 200;
    b.payload.documents[1] = structuredClone(d);
    expect(calculateSelection([a, b], { unit: "contract" })).toMatchObject({ total: 0, count: 0 });
  });
  it("14. Единая выгрузка, заявка, отсев, пустая выборка и запрет после выбора", () => {
    const c = deal("14", 2000000, { ourShareAmount: 800000 });
    const s = buildSelectionReport([c], {
      unit: "contract",
      amountBasis: "ourShare",
      procurementTitle: "Тест",
      minAmount: 500000,
    });
    expect(s.data.title).toBe("Тест");
    expect(s.data.criteria).toMatch(/Своя доля.*500 000.*800 000/);
    expect(s.data.rows[0].amountValue).toBe(800000);
    expect(s.sheet.rows[1]).toContain("800000");
    expect(s.sheet.rows[2]).toContain("800000");
    expect(buildSelectionReport([byn()], { unit: "contract" }).data.rows[0].amount).toMatch(
      /40 000,00 BYN.*29.0017.*24.12.2024.*1 160 068,00/,
    );
    expect(buildSelectionReport(parts().slice(0, 3), rules).data.rows).toHaveLength(2);
    expect(buildSelectionReport([], rules).data.rows).toEqual([]);
    const revoked = asStored({ ...c, payload: { ...c.payload, discloseAmount: false } });
    expect(() => checkedRecords([asStored(c)], [revoked], [c.id])).toThrow(/изменились/);
    expect(() => buildSelectionReport([revoked], { unit: "contract" })).toThrow(/запрещена/);
  });
  it("22. Остаток, переплата, снижение, нулевая цена, отсутствие платежа", () => {
    const c = deal("22", 420000, { adjustedAmount: 427000, paidAmount: 427000 }).payload;
    expect(contractEvidence(c).paid).toBe(false);
    expect(contractBalance({ ...c, paidAmount: 420000 })).toEqual({ outstanding: 7000, overpayment: 0 });
    expect(contractBalance({ ...c, paidAmount: 430000 })).toEqual({ outstanding: 0, overpayment: 3000 });
    expect(contractBalance({ ...c, adjustedAmount: undefined })).toEqual({
      outstanding: 0,
      overpayment: 7000,
    });
    expect(contractBalance({ ...c, adjustedAmount: 400000 })).toEqual({ outstanding: 0, overpayment: 27000 });
    expect(contractBalance({ ...c, adjustedAmount: 0 })).toEqual({ outstanding: 0, overpayment: 427000 });
    expect(contractBalance({ ...c, adjustedAmount: -1 })).toEqual({ outstanding: null, overpayment: null });
    expect(contractChecks({ ...c, adjustedAmount: -1 })).toContainEqual(
      expect.objectContaining({ code: "invalid-price" }),
    );
    expect(contractReportRow(c).amountValue).toBe(427000);
  });
});

// Export fixtures are generated only on request, in a caller-created QA directory.
it("14. Сравнение экрана и данных для настоящих обработчиков XLSX/DOCX/PDF", async () => {
  const examples = [
    buildSelectionReport([deal("QA", 2000000, { ourShareAmount: 800000 })], {
      unit: "contract",
      amountBasis: "ourShare",
      procurementTitle: "Проверка доли",
    }),
    buildSelectionReport([byn()], { unit: "contract" }),
    buildSelectionReport(parts().slice(0, 3), rules),
    buildSelectionReport([], rules),
    buildSelectionReport([stageSample()], { unit: "assignment", amountBasis: "accepted" }),
  ];
  expect(examples.map((x) => x.result.total)).toEqual([800000, 1160068, 2500000, 0, 1950000]);
  for (const { data, result } of examples)
    expect(data.rows.reduce((a, r) => a + (r.amountValue ?? 0), 0)).toEqual(result.total);
  const out = (globalThis as { process?: { env: Record<string, string> } }).process?.env
    .SBK_TEST98_CONTRACT_FIXTURES;
  if (out) {
    // @ts-expect-error Vitest runs in Node, whose types are not in the frontend.
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      out + "/reports.json",
      JSON.stringify(examples.map(({ sheet, data }) => ({ sheet, data }))),
    );
  }
});
