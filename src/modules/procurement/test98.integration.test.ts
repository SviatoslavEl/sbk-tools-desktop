import { describe, it, expect } from "vitest";
import txt from "./fixtures/test98/invitation.txt?raw";
import eml from "./fixtures/test98/invitation.eml?raw";
import html from "./fixtures/test98/invitation.html?raw";
import csv from "./fixtures/test98/monitor.csv?raw";
import { mergeInvitation, readMail, monitorRows } from "./sources";
import { proposalFromProcurement } from "../proposals/sources";
import { priceProposal } from "../proposals/pricing";
import { emptyScenario, emptyProcurement, normalizeProcurement } from "./types";
import { decodeInvitation, rubleNmc } from "./invitationPrice";
import { documentHtml, experienceReferenceBody } from "./documents";
import { criterion, verifiedExperience, freshLinks } from "./assessment";
import {
  emptyCompany,
  normalizeCompanyDirectory,
  visibleRegistration,
} from "../contracts/companies";
import {
  emptyContract,
  type ContractData,
  type ContractDocument,
} from "../contracts/types";
import { includeSelection } from "../contracts/SaveBidSelection";
import { calculateSelection } from "../contracts/selectionResult";
import type { StoredRecord } from "../../lib/storage";

const reopen = (p: unknown) =>
  normalizeProcurement(JSON.parse(JSON.stringify(p)));
describe("test.98 · связанные операции", () => {
  it.each([
    ["EML", eml],
    ["TXT", txt],
    ["HTML", html],
  ])("06, 10. Источник %s → сохранение → документ", (kind, file) => {
    const data = decodeInvitation(new TextEncoder().encode(file));
    const [invite] = readMail(data);
    expect(invite).toMatchObject({
      procedureId: "721",
      lot: "2",
      subject: "Работы & услуги",
      submissionDeadline: "2031-02-21",
      nmc: 1950000,
      currency: "RUB",
      priceMinor: 195000000,
    });
    const p = reopen(mergeInvitation(emptyProcurement(), invite).next);
    expect(p.invitation?.priceRaw).toBe(invite.priceRaw);
    expect(rubleNmc(p)).toBe(1950000);
    expect(documentHtml(p, kind, "")).toMatch(/1\s950\s000 ₽/);
    expect(documentHtml(p, kind, "")).not.toContain("<script");
    const bid = reopen({
      ...p,
      participationScenarios: [
        emptyScenario(),
        {
          ...emptyScenario(),
          id: "chosen",
          name: "Расчёт",
          selected: true,
          customerPriceGross: 1220000,
          directCosts: 900000,
        },
      ],
    });
    const proposal = proposalFromProcurement(bid, "scenario:chosen");
    expect(priceProposal(proposal.lines).totals.grossMinor).toBe("122000000");
  });
  it("10. CSV, конфликт валют и точности", () => {
    const [invite] = monitorRows(
      csv
        .trim()
        .split("\n")
        .map((line) => line.split(";")),
      "CSV",
    );
    expect(invite.priceMinor).toEqual(195000000);
    const p = reopen(
      mergeInvitation(emptyProcurement(), readMail("НМЦ: 50 000 USD")[0]).next,
    );
    expect(rubleNmc(p)).toBe(0);
    expect(
      mergeInvitation(p, readMail("НМЦ: 50 000 RUB")[0]).next.nmcCurrency,
    ).toBe("USD");
    expect(
      readMail("НМЦ: 1 800,00 RUB\nВалюта: USD")[0].priceIssue,
    ).toBeTruthy();
    expect(readMail("НМЦ: не установлена")[0].nmcNotRequired).toBe(true);
    expect(decodeInvitation(Uint8Array.from([205, 204, 214, 58, 32, 49]))).toBe(
      "НМЦ: 1",
    );
  });
  it("07. Филиалы и повторные ИНН сохраняют отдельные идентификаторы", () => {
    const company = {
      ...emptyCompany("", "head"),
      name: "Компания",
      inn: "0000000012",
      kpp: "000000001",
    };
    const projection = visibleRegistration({
      ...company,
      restrictedFields: ["inn"],
      nameHistory: [
        { name: "Первое имя", inn: company.inn, ogrn: "", to: "2020-01-01" },
      ],
    });
    expect(JSON.stringify(projection)).not.toContain(company.inn);
    expect(company.inn).toBe("0000000012");
    const branch = {
      ...company,
      legalType: "branch" as const,
      id: "branch",
      kpp: "000000002",
    };
    for (const schemaVersion of [1, 3] as const) {
      const dir = normalizeCompanyDirectory({
        schemaVersion,
        companies: [company, branch],
      });
      expect(dir.companies.map((c) => c.id)).toEqual(["head", "branch"]);
    }
    const dir = normalizeCompanyDirectory({
      schemaVersion: 3,
      companies: [company, { ...company, id: "second" }],
    });
    expect(dir.companies).toHaveLength(2);
  });
  function sample() {
    return ["a", "b"].flatMap((frameId, i) =>
      ["1", "2"].map((assignmentId, j): StoredRecord<ContractData> => {
        const id = frameId + assignmentId,
          amount = j ? 1000000 : 1500000;
        const documents = (["Договор", "ТЗ", "Акт"] as const).map(
          (type, n): ContractDocument => {
            const hash = String(100 * i + 10 * j + n + 1).padStart(64, "0");
            return {
              id: id + n,
              type,
              name: type,
              comment: "",
              relativePath: "attachments/" + id + n + ".pdf",
              sha256: hash,
              checkedHash: hash,
              verifiedAt: "2026-02-21",
              signature: "edo",
              signedBy: "both",
              coveredAmount: n === 2 ? amount : undefined,
              assignmentId,
              releaseApproved: true,
            };
          },
        );
        return {
          id,
          title: "Рамка " + id,
          createdAt: "2026-02-01",
          updatedAt: "2026-02-21",
          archived: false,
          payload: {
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
            frameId,
            assignmentId,
            documents,
          },
        };
      }),
    );
  }
  it.each([
    [4, 5000000, true],
    [3, 2500000, false],
  ] as const)(
    "08, 14. Выбрано %i работ → закупка → допуск → справка → отзыв",
    (count, total, meets) => {
      const rules = {
        unit: "contract" as const,
        amountBasis: "full" as const,
        minAmount: 2000000,
        totalThreshold: 3000000,
      };
      const p = {
        ...emptyProcurement(),
        applicantId: "p",
        status: "Подготовка" as const,
      };
      const all = sample(),
        picked = all.slice(0, count);
      const result = calculateSelection(picked, rules, all);
      expect(result).toMatchObject({ total, meets });
      expect(() =>
        includeSelection(
          { ...p, status: "Подана" },
          picked,
          rules,
          result,
          "2026-02-21",
        ),
      ).toThrow();
      const saved = reopen(
        includeSelection(p, picked, rules, result, "2026-02-21"),
      );
      const row = saved.requirements[saved.requirements.length - 1];
      expect(criterion(saved, row).confirmed).toBe(false);
      row.source = "Документация п. 2";
      row.status = "Подтверждено";
      expect(verifiedExperience(saved, row, all)?.result).toMatchObject({
        total,
        meets,
      });
      expect(criterion(saved, row, undefined, all).confirmed).toBe(meets);
      expect(experienceReferenceBody(saved).replace(/\s/g, "")).toContain(
        String(total),
      );
      expect(freshLinks(saved.experience, all)).toHaveLength(
        saved.experience.length,
      );
      const withoutMin = reopen(saved);
      const change =
        withoutMin.requirements[withoutMin.requirements.length - 1];
      delete change.rule!.perUnit;
      expect(change.rule!.experienceRules?.minAmount).toBeUndefined();
      all[0].payload.disclosureAllowed = false;
      expect(criterion(saved, row, undefined, all).confirmed).toBe(false);
      expect(freshLinks(saved.experience, all)).toHaveLength(
        saved.experience.length - 1,
      );
      expect(saved.experience[0].snapshot.disclosureAllowed).toBe(true);
    },
  );
});
