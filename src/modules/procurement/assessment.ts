import {
  calculateSelection,
  type SelectionRules,
} from "../contracts/selectionResult";
import type { ContractData } from "../contracts/types";
import type {
  ProcurementData,
  ProcurementRequirement,
  SnapshotLink,
} from "./types";
import type { StoredRecord } from "../../lib/storage";
import {
  checkStaffProof,
  staffSourceStale,
  type LiveStaff,
  type StaffProof,
} from "./staffProof";
import { snapshotDifferences } from "./snapshotComparison";

export type LiveContracts = readonly {
  id: string;
  payload: ContractData;
  archived?: boolean;
}[];
export type Rule = {
  kind: "admission" | "points" | "price" | "execution";
  who: "applicant" | "team" | "partner";
  when: "submission" | "award" | "start";
  controlDate?: string;
  periodFrom?: string;
  periodTo?: string;
  dates?: string;
  max: number;
  method: "unknown" | "threshold" | "proportion" | "manual" | "scale";
  unit?: string;
  threshold?: number;
  strict?: boolean;
  perUnit?: number;
  requiredCount?: number;
  facts?: string;
  possible?: number;
  decimals?: number;
  scale?: string;
  scaleMode?: "standalone" | "threshold";
  experienceRules?: SelectionRules;
  license?: {
    owner: string;
    date: string;
    scope: string;
    points: string;
    id: string;
    sha256: string;
  };
  licenseScope?: string;
  licensePoints?: string;
  sourceVersion?: string;
  locator?: string;
  formula?: string;
  outcome?: "fail" | "pending";
  reviewedText?: string;
  proofIds?: string[];
  staffProof?: StaffProof;
  reviewedApplicant?: string;
};
export const defaultRule = (): Rule => ({
  kind: "admission",
  who: "applicant",
  when: "submission",
  max: 0,
  method: "unknown",
});
export function currentVersion(p: ProcurementData, id?: string) {
  const v = p.documentVersions.find((d) => d.versionId === id);
  return v &&
    p.documentVersions.filter((d) => d.documentId === v.documentId).slice(-1)[0]
      ?.versionId === v.versionId
    ? v
    : undefined;
}
export function staleCondition(
  p: ProcurementData,
  row: ProcurementRequirement,
  liveStaff?: LiveStaff,
  liveContracts?: LiveContracts,
) {
  const r = row.rule;
  const control =
    r?.controlDate ||
    (r?.when === "start"
      ? p.executionStartDate
      : r?.when === "submission"
        ? p.submissionDeadline
        : "");
  return (
    !!(
      r?.license &&
      (r.license.owner !== p.applicantId ||
        r.license.date !== control ||
        r.license.scope !== r.licenseScope ||
        r.license.points !== (r.licensePoints || ""))
    ) ||
    staffSourceStale(p, row, liveStaff) ||
    !!(
      liveContracts &&
      row.evidenceKind === "Опыт" &&
      p.experience.some((link) => {
        if (!r?.proofIds?.includes(link.id)) return false;
        const live = liveContracts.find(
          (record) => record.id === link.sourceId && !record.archived,
        );
        return snapshotDifferences(link.snapshot, live?.payload)?.length !== 0;
      })
    ) ||
    row.evidenceLinks.some(
      (e) => e.stale || (!!e.versionId && !currentVersion(p, e.versionId)),
    ) ||
    !!(r?.sourceVersion && !currentVersion(p, r.sourceVersion)) ||
    !!(r?.reviewedText && r.reviewedText !== row.text) ||
    !!(
      r?.reviewedApplicant !== undefined &&
      r.reviewedApplicant !== (p.applicantId || "")
    ) ||
    !!r?.proofIds?.some(
      (id) =>
        ![...p.team, ...p.experience, ...p.calculations].some(
          (link) => link.id === id,
        ),
    )
  );
}
export function freshLinks<T>(
  links: SnapshotLink[],
  current: StoredRecord<T>[],
) {
  return links.filter((link) => {
    const row = current.find((c) => c.id === link.sourceId && !c.archived);
    if (
      !row ||
      link.snapshot.disclosureAllowed !== true ||
      (row.payload as { disclosureAllowed?: boolean }).disclosureAllowed !==
        true
    )
      return false;
    if (
      Array.isArray(link.snapshot.documents) &&
      link.snapshot.documents.some((d) => d?.disclosureBlocked === true)
    )
      return false;
    return (
      snapshotDifferences(link.snapshot, row.payload as Record<string, unknown>)
        ?.length === 0
    );
  });
}
function amount(s: string) {
  const m = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(
    s.trim().replace(/[\u00A0\u202F ]/g, ""),
  );
  if (!m) return NaN;
  const n = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(n) ? n : NaN;
}
/** Read only the chosen snapshots. Never let a manual amount replace missing acts. */
export function verifiedExperience(
  p: ProcurementData,
  row: ProcurementRequirement,
  live?: LiveContracts,
) {
  if (row.evidenceKind !== "Опыт") return;
  const r = row.rule ?? defaultRule();
  const ids = new Set(r.proofIds ?? []);
  const seen = new Set<string>();
  const all = p.experience.filter(
    (link) =>
      link.sourceModule === "contract-experience" &&
      link.snapshot &&
      Array.isArray(link.snapshot.documents),
  );
  const records = all.filter(
    (link) =>
      ids.has(link.id) && !seen.has(link.sourceId) && seen.add(link.sourceId),
  );
  const toEntry = (link: SnapshotLink) => ({
    id: link.sourceId,
    payload: link.snapshot as unknown as ContractData,
  });
  const options = r.experienceRules;
  const thresholdActive = r.method !== "scale" || r.scaleMode === "threshold";
  const result = calculateSelection(
    records.map(toEntry),
    {
      unit: "contract",
      amountBasis: "accepted",
      ...options,
      performingLegalEntityId:
        r.who === "applicant"
          ? p.applicantId
          : options?.performingLegalEntityId,
      minAmount: r.perUnit ?? options?.minAmount,
      endDateFrom: r.periodFrom || options?.endDateFrom,
      endDateTo: r.periodTo || options?.endDateTo,
      requiredCount: r.requiredCount ?? options?.requiredCount,
      totalThreshold:
        r.method === "scale"
          ? thresholdActive
            ? r.threshold
            : undefined
          : r.method === "threshold"
            ? r.threshold
            : options?.totalThreshold,
      strictTotal: thresholdActive && r.strict,
    },
    live?.filter((x) => !x.archived) ?? all.map(toEntry),
  );
  const issue =
    !records.length || ids.size !== records.length
      ? "Укажите проверенные договоры из раздела «Опыт и команда»"
      : r.who === "applicant" && !p.applicantId
        ? "Выберите заявителя для сверки опыта"
        : !result.count
          ? "Нет работ, прошедших документальную проверку и пороги"
          : r.kind === "admission" && !result.meets
            ? "Не достигнут обязательный порог опыта"
            : "";
  return { result, issue };
}

export function criterion(
  p: ProcurementData,
  row: ProcurementRequirement,
  liveStaff?: LiveStaff,
  liveContracts?: LiveContracts,
) {
  const r = row.rule ?? defaultRule();
  const stale = staleCondition(p, row, liveStaff, liveContracts);
  const control =
    r.controlDate ||
    (r.when === "submission"
      ? p.submissionDeadline
      : r.when === "start"
        ? p.executionStartDate
        : "");
  const staff =
    row.evidenceKind === "Сотрудник"
      ? checkStaffProof(p, row, control)
      : undefined;
  const expired = staff
    ? staff.failed
    : !!(row.expiresDate && control && row.expiresDate < control);
  const experience = verifiedExperience(p, row, liveContracts);
  const evidence = experience
    ? !experience.issue
    : staff
      ? staff.valid
      : (row.evidenceKind !== "Лицензия" || !r.licenseScope || !!r.license) &&
        Boolean(
          r.license ||
          row.evidence.trim() ||
          row.evidenceLinks.length ||
          r.proofIds?.length,
        );
  const cited = Boolean(
    row.source.trim() || (r.sourceVersion && r.locator?.trim()),
  );
  const confirmed =
    r.outcome !== "fail" &&
    !stale &&
    !expired &&
    evidence &&
    cited &&
    row.status === "Подтверждено" &&
    (!row.expiresDate || !!control);
  const blocked =
    r.kind === "admission" &&
    !stale &&
    row.mandatory &&
    row.status !== "Неприменимо" &&
    (expired || (r.outcome === "fail" && cited && !!row.statusBasis.trim()));
  const max =
    r.kind === "points" || r.kind === "price" ? Math.max(0, r.max || 0) : 0;
  const values = experience
    ? experience.result.groups.map((g) => amount(String(g.total)))
    : (r.facts || "").trim().split(/[;\n]/).map(amount);
  const min =
    experience || r.method === "manual" ? 0 : amount(String(r.perUnit ?? 0));
  const dates = (r.dates || "").split(/[;\n]/).map((t) => t.trim());
  const dated =
    !experience && r.method !== "manual" && !!(r.periodFrom || r.periodTo);
  const measured = values.filter(
    (x, i) =>
      x >= min &&
      (!dated ||
        (dates[i] &&
          /^\d{4}-\d{2}-\d{2}$/.test(dates[i]) &&
          Number.isFinite(Date.parse(dates[i])) &&
          new Date(dates[i]).toISOString().slice(0, 10) === dates[i] &&
          (!r.periodFrom || dates[i] >= r.periodFrom) &&
          (!r.periodTo || dates[i] <= r.periodTo))),
  );

  const sum = measured.reduce((a, b) => a + b, 0);
  const standalone =
    r.method === "scale" &&
    (r.scaleMode === "standalone" ||
      (!r.scaleMode && r.threshold == null && !r.strict));
  const ambiguous = r.method === "scale" && !standalone && !r.scaleMode;
  const limit =
    r.method === "manual" || standalone ? 0 : amount(String(r.threshold ?? 0));
  const countOk =
    measured.length >= Math.max(1, r.requiredCount ?? 1) &&
    Number.isInteger(r.requiredCount ?? 1);
  const meetsLimit =
    countOk && (standalone || (r.strict ? sum > limit : sum >= limit));
  let result: number | null = null;
  if (
    r.kind === "points" &&
    values.length &&
    values.every(Number.isFinite) &&
    Number.isSafeInteger(sum) &&
    Number.isFinite(min) &&
    Number.isFinite(limit)
  ) {
    if (
      !experience &&
      r.method === "manual" &&
      values.length === 1 &&
      row.statusBasis.trim() &&
      sum <= max * 100
    )
      result = sum / 100;
    if (
      r.method === "threshold" &&
      (r.threshold != null || r.requiredCount != null)
    )
      result = countOk && (r.strict ? sum > limit : sum >= limit) ? max : 0;
    if (r.method === "proportion" && limit > 0)
      result = countOk ? Math.min(max, (max * sum) / limit) : 0;
    if (
      r.method === "scale" &&
      r.scale?.trim() &&
      !ambiguous &&
      (standalone || r.threshold != null) &&
      max > 0 &&
      Number.isFinite(max) &&
      Number.isInteger(r.decimals ?? 2) &&
      (r.decimals ?? 2) >= 0 &&
      (r.decimals ?? 2) <= 4 &&
      Number.isInteger(r.requiredCount ?? 1) &&
      (r.requiredCount ?? 1) >= 1
    ) {
      const pairs = r.scale.split(";").map((t) => t.split(":").map(amount));
      if (
        pairs.every(
          ([v, score, ...rest], i) =>
            !rest.length &&
            Number.isFinite(v) &&
            Number.isFinite(score) &&
            score <= amount(String(max)) &&
            (!i || (v > pairs[i - 1][0] && score >= pairs[i - 1][1])),
        )
      ) {
        result = meetsLimit
          ? Math.max(
              0,
              ...pairs.filter(([v]) => sum >= v).map(([, s]) => s / 100),
            )
          : 0;
      }
    }
  }
  const scaleExplanation =
    r.method !== "scale"
      ? ""
      : ambiguous
        ? "Сверьте методику сохранённой шкалы и выберите режим"
        : result === null
          ? "Уточните шкалу, порог или факты"
          : "Сумма " +
            (sum / 100).toLocaleString("ru-RU") +
            " · " +
            (standalone
              ? "самостоятельная шкала без порога"
              : (r.strict ? "> " : "≥ ") +
                (limit / 100).toLocaleString("ru-RU")) +
            (!countOk
              ? " · недостаточно единиц"
              : !meetsLimit
                ? " · порог не достигнут"
                : " · применена шкала");
  const factor = 10 ** Math.max(0, Math.min(4, Math.floor(r.decimals ?? 2)));
  const points =
    confirmed && !blocked && result !== null
      ? Math.min(max, Math.round((result + Number.EPSILON) * factor) / factor)
      : 0;
  const possible =
    r.kind === "price" || r.outcome === "fail" || blocked || stale
      ? 0
      : Math.min(Math.max(0, max - points), Math.max(0, r.possible ?? 0));
  const reason = stale
    ? "Изменилась редакция или основание"
    : experience?.issue
      ? experience.issue
      : staff?.reason
        ? staff.reason
        : blocked
          ? "Подтверждено несоответствие"
          : r.kind === "price"
            ? "Зависит от цен конкурентов"
            : !cited
              ? "Нет ссылки на условие"
              : !confirmed
                ? "Нужно подтвердить"
                : r.kind === "points" && r.method === "scale" && result === null
                  ? scaleExplanation
                  : r.kind === "points" && result === null
                    ? "Уточнить формулу или факты"
                    : "Проверено";
  return {
    r,
    control,
    stale,
    blocked,
    confirmed:
      confirmed && !blocked && (r.kind !== "points" || result !== null),
    scaleExplanation,
    experience,
    max,
    points,
    possible,
    reason,
    eligible: measured.length,
    sum: sum / 100,
    loss: r.kind === "price" ? 0 : Math.max(0, max - points - possible),
  };
}
export function assessment(
  p: ProcurementData,
  liveStaff?: LiveStaff,
  liveContracts?: LiveContracts,
) {
  const rows = p.requirements
    .filter((row) => row.status !== "Неприменимо")
    .map((row) => ({ row, ...criterion(p, row, liveStaff, liveContracts) }));
  const total = (field: "max" | "points" | "possible", price = false) =>
    Math.round(
      rows
        .filter((x) => !price || x.r.kind === "price")
        .reduce((n, x) => n + x[field], 0) * 10000,
    ) / 10000;
  const points = total("points"),
    price = total("max", true);
  const pending = rows.filter(
    (x) =>
      x.r.kind === "admission" && x.row.mandatory && !x.confirmed && !x.blocked,
  );
  const blockers = rows.filter((x) => x.blocked);
  return {
    rows,
    points,
    price,
    max: total("max"),
    possible: total("possible"),
    ceiling: Math.round((price + points) * 10000) / 10000,
    blockers,
    pending,
    admission: blockers.length
      ? "Есть препятствия"
      : pending.length ||
          !rows.some((x) => x.row.mandatory && x.r.kind === "admission") ||
          !p.applicantId
        ? "Требует проверки"
        : "Подтверждён",
    preliminary:
      !!p.intakeIssues?.length ||
      p.documentVersions.some(
        (v) =>
          currentVersion(p, v.versionId) && v.processingStatus !== "Обработан",
      ) ||
      rows.some(
        (x) =>
          x.stale ||
          (x.r.kind === "points" &&
            (!x.confirmed || x.reason === "Уточнить формулу или факты")),
      ),
  };
}
export function routeBarriers(
  p: ProcurementData,
  route: "own" | "hire" | "subcontract" | "collective" | "entity",
  liveStaff?: LiveStaff,
  liveContracts?: LiveContracts,
) {
  return assessment(p, liveStaff, liveContracts)
    .rows.filter((x) => x.row.mandatory && !x.confirmed)
    .map((x) => {
      const potential =
        route !== "own" &&
        x.r.who !== "applicant" &&
        x.r.when !== "submission" &&
        !x.blocked;
      return {
        text: x.row.text,
        potential,
        action:
          route === "entity"
            ? "Выберите другое юрлицо и проверьте его допуск и опыт заново"
            : potential
              ? "Проверить разрешение, договор и срок привлечения"
              : "Подтвердить требование к участнику в установленный срок",
      };
    });
}
