import { describe, it, expect } from "vitest";
import {
  assessment,
  criterion,
  routeBarriers,
  defaultRule,
  type Rule,
} from "./assessment";
import {
  readMail,
  monitorRows,
  procedureKey,
  mergeInvitation,
  reconcileSheet,
  localDate,
} from "./sources";
import {
  emptyProcurement,
  emptyRequirement,
  emptyScenario,
  emptyChecklist,
  type ProcurementDocumentVersion,
  type ProcurementRequirement,
} from "./types";
import {
  replaceDocumentVersion,
  scenarioFinancials,
  calculateGoNoGo,
} from "./domain";
import { packageIssues } from "./BidPackage";
import { suggestRules } from "./RuleProposals";

const rule = (patch: Partial<Rule>, ok = true): ProcurementRequirement => ({
  ...emptyRequirement(),
  text: "Условие",
  source: "п. 2",
  evidence: ok ? "Приложение" : "",
  status: ok ? "Подтверждено" : "Не подтверждено",
  rule: { ...defaultRule(), ...patch },
});
const document = (
  id: string,
  v: string,
  line: string,
): ProcurementDocumentVersion => ({
  documentId: id,
  versionId: v,
  fileName: v + ".pdf",
  mimeType: "application/pdf",
  sizeBytes: 2,
  sha256: v,
  source: "Источник",
  addedAt: "",
  extractionEngineVersion: "1",
  processingStatus: "Обработан",
  warnings: [],
  extractedText: line,
  fragments: [{ id: "l", text: line, locator: "стр. 1" }],
});
describe("Проверка условий и комплекта", () => {
  it.each([
    [44, 9, 23, 24],
    [38, 14, 24, 24],
  ])(
    "не складывает условные баллы и цену с подтверждёнными %s",
    (price, proof, other, extra) => {
      const p = {
        ...emptyProcurement(),
        applicantId: "own",
        requirements: [
          rule({ kind: "price", max: price }),
          rule({
            kind: "points",
            method: "threshold",
            threshold: 1,
            max: proof,
            facts: "1",
          }),
          rule({ kind: "points", max: other, possible: other }, false),
          rule({ kind: "points", max: extra }, false),
        ],
      };
      expect(assessment(p)).toMatchObject({
        points: proof,
        price,
        ceiling: proof + price,
        max: 100,
        possible: other,
        preliminary: true,
      });
      expect(assessment(p).rows[0].loss).toBe(0);
    },
  );
  it("единицы, копейки, шкала, неизвестная методика", () => {
    const score = (r: Partial<Rule>) =>
      criterion(
        emptyProcurement(),
        rule({
          kind: "points",
          method: "threshold",
          threshold: 500,
          strict: true,
          requiredCount: 2,
          max: 7,
          ...r,
        }),
      ).points;
    expect(
      score({
        facts: ";1000",
        requiredCount: 1,
        dates: "2030-01-01;2025-01-01",
        periodFrom: "2030-01-01",
      }),
    ).toBe(0);
    expect(score({ facts: "100;400" })).toBe(0);
    expect(score({ facts: "100;400,01" })).toBe(7);
    expect(score({ facts: "1000" })).toBe(0);
    expect(score({ facts: "1000;190", perUnit: 200 })).toBe(0);
    expect(score({ facts: "1000;200", perUnit: 200 })).toBe(7);
    expect(
      score({ facts: "201;202", method: "scale", scaleMode: "standalone", scale: "300:2;500:7" }),
    ).toBe(2);
    expect(score({ facts: "201;202", method: "unknown" })).toBe(0);
    expect(score({ facts: "201;202", method: "proportion", decimals: 1 })).toBe(
      5.6,
    );
  });
  it("условия к своей компании не выполняются заменой команды", () => {
    const applicant = rule({ who: "applicant" }),
      team = rule({ kind: "execution", who: "team", when: "start" }, false);
    const p = {
      ...emptyProcurement(),
      applicantId: "applicant",
      requirements: [applicant, team],
    };
    expect(assessment(p).admission).toBe("Подтверждён");
    expect(routeBarriers(p, "hire")[0].potential).toBe(true);
    const work = { ...emptyScenario(), customerPriceGross: 1220, vatRate: 22 };
    expect(scenarioFinancials({ ...work, directCosts: 900 }).profit).toBe(100);
    expect(scenarioFinancials({ ...work, hours: 11, rate: 100 }).profit).toBe(
      -100,
    );
    expect(() =>
      scenarioFinancials({ ...work, partnerShare: 100, directCosts: 100 }),
    ).toThrow(/недостижима/);
    expect(() => scenarioFinancials({ ...work, hours: 11 })).toThrow(/ставку/);
    expect(() => scenarioFinancials(work)).toThrow(/Себестоимость/);
    p.requirements[0] = {
      ...rule({ who: "applicant", outcome: "fail" }, false),
      statusBasis: "Нет собственного опыта",
    };
    expect(assessment(p).blockers).toHaveLength(1);
    for (const path of ["hire", "subcontract", "collective"] as const)
      expect(routeBarriers(p, path)[0].potential).toBe(false);
    expect(calculateGoNoGo(p.goNoGoCriteria).decision).not.toBe(
      "Не участвовать",
    );
  });
  it("не засчитывает лицензию прошлого участника и иной срок", () => {
    const p = {
      ...emptyProcurement(),
      applicantId: "own",
      submissionDeadline: "2031-02-01",
    };
    const r = rule({
      licenseScope: "сервис",
      license: {
        owner: "own",
        date: p.submissionDeadline,
        scope: "сервис",
        points: "",
        id: "l",
        sha256: "abc",
      },
    });
    r.evidenceKind = "Лицензия";
    expect(criterion(p, r).confirmed).toBe(true);
    expect(criterion({ ...p, applicantId: "other" }, r).stale).toBe(true);
    expect(criterion({ ...p, submissionDeadline: "2031-03-01" }, r).stale).toBe(
      true,
    );
  });
  it("смена документа сбрасывает зависимость, сохраняет источник и отмечает расхождения", () => {
    const old = document("first", "a", "Требуется не менее 2 проектов");
    const p = replaceDocumentVersion(emptyProcurement(), old);
    p.requirements = [rule({ sourceVersion: "a" }), rule({})];
    p.checklist = [
      {
        ...emptyChecklist(),
        done: true,
        approvedHash: "a",
        reviewedRevision: p.revision,
        approvedBy: "QA",
        includeInPackage: true,
        fileVersionId: "a",
      },
    ];
    expect(packageIssues(p)).toEqual([]);
    const changed = replaceDocumentVersion(
      p,
      document("first", "b", "Требуется не менее 3 проектов"),
    );
    expect(assessment(changed).rows.map((r) => r.stale)).toEqual([true, false]);
    expect(packageIssues(changed).length).toBeGreaterThan(0);
    const diff = suggestRules(
      replaceDocumentVersion(
        changed,
        document("other", "c", old.extractedText),
      ),
    );
    expect(diff.differences[0].removed).toEqual([old.extractedText]);
    expect(diff.found[1].conflict?.text).toContain("3");
    expect(p.documentVersions).toEqual([old]);
  });
});
describe("Почта и монитор без отправки", () => {
  const mail =
    "From: QA <qa@example.invalid>\nSubject: Запрос\nMessage-ID: example\n\nПроцедура: XA17\nПлощадка: QA\nСрок подачи: 21.02.2031 9:35 МСК\nПредмет: Работы\nНМЦ: 55 232,45 ₽\nПроцедура: BB8\nПлощадка: QA\nПредмет: Аудит\nИдём, если успеем\n>Подтверждено";
  it("разные процедуры и цитата, даты с часовым поясом", () => {
    const list = readMail(mail);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      nmc: 55232.45,
      submissionDeadline: "2031-02-21",
      submissionTime: "09:35",
      timeZone: "МСК",
    });
    expect(list[1].stage).toBe("Условное согласие");
    expect(procedureKey(list[0])).not.toEqual(procedureKey(list[1]));
    expect(localDate("30.02.2030")).toBe("");
    expect(readMail(mail.replace("9:35", "26:80"))[0].submissionTime).toBe("");
  });
  it("решение человека сохраняется при повторном импорте и изменении срока", () => {
    const source = readMail(mail)[0];
    const p = mergeInvitation(emptyProcurement(), source).next;
    p.reviewStage = "Отказ";
    const retry = mergeInvitation(p, source).next;
    expect(retry.correspondence).toHaveLength(1);
    const update = { ...source, submissionDeadline: "2032-01-01" };
    expect(procedureKey(update)).toBe(procedureKey(source));
    const result = mergeInvitation(retry, update);
    expect(result.conflicts).toContain("submissionDeadline");
    expect(result.next.submissionDeadline).toEqual(source.submissionDeadline);
    expect(result.next.reviewStage).toBe("Отказ");
  });
  it("извлекает вложение отдельно от текста без выполнения его инструкций", () => {
    const files: { name: string; encoded?: string }[] = [];
    const [v] = readMail(
      'Content-Type: multipart/mixed; boundary="aa"\n\n--aa\nContent-Type: text/plain\n\nПроцедура: TT1\nПредмет: Работы\n--aa\nContent-Disposition: attachment; filename="form.pdf"\nContent-Transfer-Encoding: base64\n\nYUJD\n--aa--',
      "Входящее",
      files,
    );
    expect(v.subject).toBe("Работы");
    expect(v.evidence).not.toContain("YUJD");
    expect(files).toEqual([{ name: "form.pdf", encoded: "YUJD" }]);
  });
  it("не засчитывает согласие на NDA, черновик, цитату или запрос цены", () => {
    for (const content of [
      "Согласовали NDA",
      "Уточните стоимость",
      "> Да, участвуем",
      "Подтверждено",
    ]) {
      const items = readMail(
        "X-Unsent: 1\nFrom: qa@example.invalid\n\n" + content,
      );
      expect(items[0].kind).toBe("Черновик");
      expect(items[0].stage).toBe("Рассмотрение");
      expect(readMail(content)[0].stage).not.toBe("Участие подтверждено");
    }
  });
  it("читает заголовки и ограничивает рабочий блок, не затирает вычисления", () => {
    const rows = [
      ["Тема"],
      ["Предмет", "Клиент", "Площадка", "Процедура", "Цена с НДС"],
      ["Демо", "Пример", "QA", "XA17", "=A2"],
      [],
      ["Прочее", "Еще"],
    ];
    const [v, ...rest] = monitorRows(rows, "Тендера в работе");
    expect(rest).toHaveLength(0);
    expect(procedureKey(v)).toBe(procedureKey(readMail(mail)[0]));
    const before = v.table!,
      now = { ...before, клиент: "Вручную" };
    expect(
      reconcileSheet(now, before, { "цена с ндс": "300", клиент: "Замена" }),
    ).toEqual({ proposed: now, conflicts: ["клиент"] });
    expect(() => monitorRows(rows, "Активные тендеры")).toThrow();
  });
});
