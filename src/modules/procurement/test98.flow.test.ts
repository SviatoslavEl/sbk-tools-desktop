import { describe, expect, it } from "vitest";
import { readMail, mergeInvitation, monitorRows } from "./sources";
import {
  emptyProcurement,
  normalizeProcurement,
  emptyRequirement,
} from "./types";
import { criterion, defaultRule, type Rule } from "./assessment";
import { documentHtml } from "./documents";
import { detectContractRisks } from "./domain";
import { parseRegistryRequest } from "../search/registryQuery";
import { recordEntry, searchEntries } from "../search";
import { buildTaskQueue } from "../dashboard/tasks";
import { matchTerms } from "../search/terms";
import { emptyTenderSchedule, emptyAssignment } from "../tender-calendar/types";
import {
  daysTo,
  scheduleRisks,
  staffLoad,
  assignmentHoursPerDay,
} from "../tender-calendar/domain";
import { procurementDeadline } from "./deadlines";
import { analyseQuality, type QualityInput } from "../status/qualityReview";
import { emptyCompany } from "../contracts/companies";
import { companySpreadsheet } from "../contracts/companyExport";
import { emptyStaff } from "../staff/types";
import type { StoredRecord } from "../../lib/storage";
const row = <T>(id: string, payload: T): StoredRecord<T> => ({
  id,
  title: "Тест",
  payload,
  archived: false,
  createdAt: "2026-01-01",
  updatedAt: "2026-12-24",
});
const check = (patch: Partial<QualityInput>) =>
  analyseQuality({
    staff: [],
    contracts: [],
    procurements: [],
    companies: [],
    sizes: new Map(),
    ...patch,
  });
describe("test.98", () => {
  it("04 индекс не смешивает редакции и номера договоров", () => {
    const entries = ["57580.1-2017", "57580.1-2020", "57580.2-2017"].map(
      (standard, i) =>
        recordEntry(
          row(String(i), {
            subject: "ГОСТ Р " + standard,
            number: i ? "другой" : "73/26-cs",
          }),
          "contracts",
        ),
    );
    const hits = (q: string) =>
      searchEntries(entries, q)
        .filter((h) => h.kind === "exact")
        .map((h) => h.id);
    expect(hits("ГОСТ Р 57580.1‑2017")).toEqual(["0"]);
    expect(hits("57580.1").sort()).toEqual(["0", "1"]);
    expect(parseRegistryRequest("Найди договоры 57580.1")?.field).toBe("all");
    expect(parseRegistryRequest("Найди договор 73/26-cs")?.field).toBe(
      "contract-number",
    );
  });
  it("04 ГОСТ и номера", () => {
    for (const q of [
      "ГОСТ Р 57580.1-2017",
      "ГОСТ Р 57580.1‑2017",
      "гост   р 57580.1 – 2017",
    ]) {
      expect(matchTerms(q, "73/26-cs · ГОСТ Р 57580.1-2017").kind).toBe(
        "exact",
      );
      for (const s of ["ГОСТ Р 57580.1-2020", "ГОСТ Р 57580.2-2017"])
        expect(matchTerms(q, s).kind).not.toBe("exact");
    }
    expect(matchTerms("57580.1", "ГОСТ Р 57580.1-2026").kind).toBe("exact");
    expect(matchTerms("73/26-cs", "73/26-cs").kind).toBe("exact");
    expect(matchTerms("73/26-cs", "73/26-cf").kind).toBe("none");
  });
  it("06 сроки разных лет, не склеивать лоты, просрочена только подготовка", () => {
    const bids = [2026, 2027, 2028, 2029].map((y, i) =>
      row(String(i), {
        ...emptyProcurement(),
        status: "Подана" as const,
        submissionDeadline: y + "-07-22",
        procedureId: String(925331888 + i),
        customer: "А",
        platform: "Пример",
        lot: i === 3 ? "3" : String(i + 1),
      }),
    );
    const result = check({
      procurements: [
        ...bids,
        row("past", {
          ...emptyProcurement(),
          submissionDeadline: "2001-01-01",
        }),
      ],
    });
    expect(result.filter((f) => f.rule === "year-gap")).toHaveLength(4);
    expect(
      result.filter((f) => f.rule === "overdue").map((f) => f.recordId),
    ).toEqual(["past"]);
    expect(result.some((f) => f.rule === "duplicate")).toBe(false);
  });
  it("06 отдельное изменение времени не меняет суть снимка, изменение срока видно", () => {
    const staff = {
      ...emptyStaff(),
      documents: [{ expiresDate: "2026-09-10", id: "demo" }],
      updatedAt: "2026-12-22",
    };
    const snapshot = { ...staff, updatedAt: "2026-09-17" };
    const bids = [
      row("p", {
        ...emptyProcurement(),
        team: [
          {
            id: "s",
            title: "A",
            sourceId: "person",
            sourceModule: "staff" as const,
            snapshot,
            capturedAt: "2026-09-17",
          },
        ],
      }),
    ];
    const inspect = () =>
      check({
        procurements: bids,
        staff: [
          row("person", staff as unknown as ReturnType<typeof emptyStaff>),
        ],
      }).filter((f) => f.rule === "snapshot");
    expect(inspect()).toHaveLength(0);
    staff.documents = [{ expiresDate: "2028-01-01", id: "demo" }];
    expect(inspect()[0].source).toMatch(/2026-09-10.*2028-01-01/s);
    expect(snapshot.documents[0].expiresDate).toBe("2026-09-10");
  });
  it("07 ИНН по роли и доступу", () => {
    const c = { ...emptyCompany(), scope: "internal" as const };
    const inspect = (props: object) =>
      check({
        companies: [{ ...c, ...props }],
        procurements: [row("b", { ...emptyProcurement(), applicantId: c.id })],
      }).filter((f) => f.tool === "counterparties");
    expect(inspect({}).find((f) => f.rule === "missing-inn")?.bids[0].id).toBe(
      "b",
    );
    expect(
      inspect({ legalType: "foreign" }).some((f) => f.rule === "missing-inn"),
    ).toBe(false);
    const hidden = inspect({ restrictedFields: ["inn"], inn: "1234567" });
    expect(hidden.some((f) => f.rule === "inn-access")).toBe(true);
    expect(JSON.stringify(hidden)).not.toContain("1234567");
    expect(inspect({ inn: "1234" }).some((f) => f.rule === "inn")).toBe(true);
  });
  it.each([
    ["1.950.000,00 руб.", 1950000],
    ["1,950,000.00 RUB", 1950000],
    ["1 950 000,25 ₽", 1950000.25],
    ["1 950 000,25 ₽", 1950000.25],
    ["1,950", undefined],
    ["50 000 USD", 50000],
  ] as const)("10 цена %s", (str, expected) => {
    const source = readMail("НМЦ: " + str)[0];
    expect(source.nmc).toBe(expected);
    const saved = normalizeProcurement(
      JSON.parse(
        JSON.stringify(mergeInvitation(emptyProcurement(), source).next),
      ),
    );
    if (str.includes("USD"))
      expect(documentHtml(saved, "", "")).toMatch(/50\s000 USD/);
    if (!expected)
      expect(source).toMatchObject({
        priceRaw: str,
        priceIssue: expect.any(String),
      });
  });
  it("10 HTML, цитаты, две процедуры, пустая цена, конфликт", () => {
    const input =
      "Content-Type: text/html\n\n<p>Процедура: 1</p><p>Предмет: А &amp; Б</p><p>Срок подачи: 21.02.2031</p><table><tr><td>НМЦ:</td><td>50&nbsp;000 USD</td></tr></table><p>Процедура: 2</p><p>Предмет: В</p><blockquote>НМЦ: 4 ₽</blockquote>";
    const mail = readMail(input);
    expect(mail).toHaveLength(2);
    expect(mail[0]).toMatchObject({
      subject: "А & Б",
      submissionDeadline: "2031-02-21",
      nmc: 50000,
      currency: "USD",
    });
    expect(mail[1].nmc).toBeUndefined();
    expect(
      mergeInvitation({ ...emptyProcurement(), nmc: 15 }, mail[0]).next.nmc,
    ).toBe(15);
    expect(
      monitorRows(
        [
          ["Клиент", "Предмет", "НМЦ"],
          ["А", "Б", "1.950.000,00 руб."],
        ],
        "CSV",
      )[0].nmc,
    ).toBe(1950000);
  });
  it("11 обязательная и самостоятельная шкалы, старые данные", () => {
    const score = (patch: Partial<Rule> & { scaleMode?: string }) =>
      criterion(emptyProcurement(), {
        ...emptyRequirement(),
        source: "п.1",
        status: "Подтверждено",
        evidence: "Акт",
        rule: {
          ...defaultRule(),
          kind: "points",
          method: "scale",
          max: 10,
          threshold: 1500000,
          scale: "1000000:7;2000000:10",
          facts: "1000000",
          ...patch,
        },
      });
    expect(score({ scaleMode: "threshold" }).points).toBe(0);
    expect(score({ scaleMode: "threshold", facts: "1500000" }).points).toBe(7);
    expect(
      score({ scaleMode: "threshold", facts: "1500000", strict: true }).points,
    ).toBe(0);
    expect(score({ scaleMode: "threshold", facts: "2000000" }).points).toBe(10);
    expect(score({ scaleMode: "standalone" }).points).toBe(7);
    expect(score({ scaleMode: "standalone", requiredCount: 2 }).points).toBe(0);
    expect(score({ scaleMode: "threshold", facts: "1499999,99" }).points).toBe(
      0,
    );
    expect(
      score({ scaleMode: "standalone", scale: "1000000:7,25", decimals: 1 })
        .points,
    ).toBe(7.3);
    for (const r of [
      {},
      { scaleMode: "standalone", scale: "1:7;1:10" },
      { scaleMode: "standalone", facts: "" },
    ] as const)
      expect(score(r).confirmed).toBe(false);
  });
  it("17 контакты с пустыми полями", () => {
    const c = {
      ...emptyCompany(),
      name: "Тест",
      decisionMakers: ["А", "Б"].map((fullName, i) => ({
        id: fullName,
        isPrimary: !i,
        fullName,
        position: "",
        department: "",
        email: i ? "" : "a@example.test",
        phone: i ? "0012" : "",
        notes: "",
      })),
    };
    expect(
      companySpreadsheet(
        [c],
        [c],
        ["name", "makers", "email", "phone"],
        true,
      ).rows.slice(1),
    ).toEqual([
      ["Тест", "А", "a@example.test", ""],
      ["Тест", "Б", "", "0012"],
    ]);
    expect(
      companySpreadsheet([c], [c], ["name", "makers"], false).rows,
    ).toHaveLength(2);
    expect(companySpreadsheet([c], [c], ["name"], true).rows).toHaveLength(2);
  });
  it("23 дни по часовому поясу", () => {
    for (const [zone, h] of [
      ["Europe/Moscow", 3],
      ["UTC+09:00", 9],
      ["МСК", 3],
    ] as const)
      for (const m of [-1, 0, 30, 179, 180]) {
        const now = new Date(Date.UTC(2026, 11, 24, -h, m));
        const bid = {
          ...emptyProcurement(),
          submissionDeadline: "2026-12-24",
          timeZone: zone,
        };
        expect(buildTaskQueue([row("test", bid)], [], [], now)[0]?.period).toBe(
          m < 0 ? "week" : "today",
        );
        expect(procurementDeadline(bid, now).days).toBe(m < 0 ? 1 : 0);
        expect(daysTo(bid.submissionDeadline, now, zone)).toBe(m < 0 ? 1 : 0);
      }
  });
  it("23 выходные и пересечения", () => {
    const a = {
      ...emptyAssignment(),
      staffId: "s",
      plannedHours: 16,
      startDate: "2026-12-26",
      endDate: "2026-12-27",
      allowWeekends: false,
    };
    const s = {
      ...emptyTenderSchedule(),
      assignments: [a],
      estimatedHours: 16,
      internalDeadline: "2026-12-29",
      submissionDeadline: "2026-12-30",
    };
    expect(scheduleRisks(s, [s]).join(" ")).toContain("Не распределено 16");
    expect(assignmentHoursPerDay(a)).toBe(0);
    a.allowWeekends = true;
    expect(staffLoad("s", [s], "2026-12-24", "2026-12-31").plannedHours).toBe(
      16,
    );
    expect(staffLoad("s", [s], "2026-12-27", "2026-12-31").plannedHours).toBe(
      8,
    );
    expect(
      staffLoad("s", [s, s], "2026-12-27", "2026-12-31").conflicts,
    ).toHaveLength(1);
  });
  for (const [id, yes, no] of [
    [
      "unlimited-liability",
      "Неограниченная ответственность исполнителя",
      "Ответственность исполнителя ограничена ценой договора",
    ],
    [
      "free-extra-work",
      "Дополнительные работы без оплаты",
      "Дополнительные работы оплачиваются отдельно",
    ],
    [
      "subcontract-ban",
      "Привлечение субподрядчиков запрещено",
      "Субподряд допускается с согласия заказчика",
    ],
    [
      "exclusive-rights",
      "Исключительные права передаются Заказчику",
      "Исключительные права не передаются Заказчику",
    ],
    [
      "termination",
      "Односторонний отказ от договора разрешён",
      "Односторонний отказ от договора не допускается",
    ],
    [
      "unilateral-scope",
      "Одностороннее изменение объёма работ",
      "Изменение объёма работ допускается только по соглашению сторон",
    ],
    [
      "payment-delay",
      "Оплата производится через 180 дней после приёмки",
      "Гарантия составляет 180 дней",
    ],
  ]) {
    const found = (text: string) =>
      detectContractRisks(text).some(
        (x) => x.ruleId === id && x.match && x.explanation,
      );
    it("24 находит " + id, () => expect(found(yes)).toBe(true));
    it("24 исключает " + id, () => expect(found(no)).toBe(false));
  }
  it("24 переносы и соседние условия", () => {
    const items = detectContractRisks(
      "1. Исключительные права не передаются.\n2. Одностороннее изменение\nобъема работ.\n3. Оплата производится через 90 дней. Гарантия составляет 180 дней.",
    );
    expect(items.map((i) => i.ruleId).sort()).toEqual([
      "payment-delay",
      "unilateral-scope",
    ]);
    expect(
      items.find((i) => i.ruleId === "payment-delay")?.match,
    ).not.toContain("Гарантия");
  });
  it("24 предмет и отрицание", () => {
    expect(
      matchTerms(
        "пентест",
        "Тестирование уязвимости информационной инфраструктуры на проникновение",
      ).kind,
    ).toBe("exact");
    expect(matchTerms("пентест", "аудит без пентеста").kind).not.toBe("exact");
    expect(matchTerms("пентест", "Аудит без пентеста. Пентест сети").kind).toBe(
      "exact",
    );
  });
});
